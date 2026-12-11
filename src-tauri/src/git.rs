use serde::{Deserialize, Serialize};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

/// Optional git context for a working directory. All fields are None when git
/// is missing, the directory is not a repo, or any error occurs — callers
/// must treat that as normal and keep working.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitInfo {
    pub branch: Option<String>,
    pub dirty: bool,
    pub ahead_behind: Option<String>,
    pub repo_root: Option<String>,
    pub error: Option<String>,
}

/// Returns git branch/status for `cwd` using the system `git` binary only.
/// Never scans the whole filesystem; only queries the given directory.
/// Timeout: 8s per git invocation. No shell is spawned.
///
/// Error taxonomy (all graceful, never panics):
/// - invalid / over-long / NUL paths → "Invalid directory"
/// - network folder on Windows (`\\server\share`, ...) → "Network folders are not checked"
/// - missing path → "Directory does not exist"
/// - permission-denied / inaccessible → "Directory is not accessible"
/// - existing non-directory → "Not a directory"
/// - git binary absent from PATH → "Git is not installed or not on PATH"
/// - otherwise not a repo / git failure → "Not a git repository or git is missing"
pub fn get_git_info(cwd: &str) -> GitInfo {
    get_git_info_guarded(cwd).0
}

/// [`get_git_info`], plus the [`ProbeGuard`] it worked out for the repository (`None` when it
/// stopped before, or the repository's config could not be checked).
fn get_git_info_guarded(cwd: &str) -> (GitInfo, Option<ProbeGuard>) {
    let mut guard = None;
    let info = probe_git_info(cwd, &mut guard);
    (info, guard)
}

fn probe_git_info(cwd: &str, guard: &mut Option<ProbeGuard>) -> GitInfo {
    let trimmed = cwd.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains('\0') {
        return GitInfo {
            branch: None,
            dirty: false,
            ahead_behind: None,
            repo_root: None,
            error: Some("Invalid directory".to_string()),
        };
    }
    // Never probe a network folder, whoever named it: even the existence check below makes
    // Windows connect to the server and sign in with the user's credentials, and the
    // repository there is whatever that server serves (SEC2-05).
    if crate::pty::is_network_path(trimmed) {
        return GitInfo {
            branch: None,
            dirty: false,
            ahead_behind: None,
            repo_root: None,
            error: Some("Network folders are not checked".to_string()),
        };
    }
    match std::fs::symlink_metadata(trimmed) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return GitInfo {
                branch: None,
                dirty: false,
                ahead_behind: None,
                repo_root: None,
                error: Some("Directory does not exist".to_string()),
            };
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return GitInfo {
                branch: None,
                dirty: false,
                ahead_behind: None,
                repo_root: None,
                error: Some("Directory is not accessible".to_string()),
            };
        }
        Err(_) => {
            return GitInfo {
                branch: None,
                dirty: false,
                ahead_behind: None,
                repo_root: None,
                error: Some("Directory does not exist".to_string()),
            };
        }
        Ok(md) => {
            if !md.file_type().is_dir() && !md.file_type().is_symlink() {
                return GitInfo {
                    branch: None,
                    dirty: false,
                    ahead_behind: None,
                    repo_root: None,
                    error: Some("Not a directory".to_string()),
                };
            }
            if !Path::new(trimmed).is_dir() {
                // Symlink to non-dir, permission shadow, or racing delete.
                return GitInfo {
                    branch: None,
                    dirty: false,
                    ahead_behind: None,
                    repo_root: None,
                    error: Some("Directory is not accessible".to_string()),
                };
            }
        }
    }
    if !git_binary_available() {
        return GitInfo {
            branch: None,
            dirty: false,
            ahead_behind: None,
            repo_root: None,
            error: Some("Git is not installed or not on PATH".to_string()),
        };
    }
    let root = match run_git(trimmed, &["rev-parse", "--show-toplevel"]) {
        Some(r) if !r.trim().is_empty() => r.trim().to_string(),
        _ => {
            return GitInfo {
                branch: None,
                dirty: false,
                ahead_behind: None,
                repo_root: None,
                error: Some("Not a git repository or git is missing".to_string()),
            };
        }
    };

    // 1. Try `branch --show-current` (works for regular branches even with 0 commits)
    let mut branch = run_git(trimmed, &["branch", "--show-current"])
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    // 2. If None, try `symbolic-ref --short HEAD`
    if branch.is_none() {
        branch = run_git(trimmed, &["symbolic-ref", "--short", "HEAD"])
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }

    // 3. If None, try `rev-parse --abbrev-ref HEAD`
    if branch.is_none() {
        if let Some(b) = run_git(trimmed, &["rev-parse", "--abbrev-ref", "HEAD"]) {
            let b_trimmed = b.trim();
            if b_trimmed != "HEAD" && !b_trimmed.is_empty() {
                branch = Some(b_trimmed.to_string());
            }
        }
    }

    // 4. Detached HEAD check: if branch is still None, try `rev-parse --short HEAD`
    if branch.is_none() {
        if let Some(sha) = run_git(trimmed, &["rev-parse", "--short", "HEAD"]) {
            let sha_trimmed = sha.trim();
            if !sha_trimmed.is_empty() {
                branch = Some(format!("detached@{}", sha_trimmed));
            }
        }
    }

    // 5. Fallback for brand-new repository with 0 commits
    if branch.is_none() {
        branch = Some("main".to_string());
    }

    // -c core.quotepath=off prevents git from C-string-quoting paths that
    // contain spaces, Unicode, or other non-ASCII bytes. Without this flag,
    // `git status --porcelain` wraps those paths in double quotes with
    // backslash escapes, breaking the downstream path parser.
    // `status` can run filter drivers, so it only runs once they are switched off; when the
    // repository's config cannot be checked the tree is reported clean rather than probed.
    *guard = probe_guard(trimmed);
    let status = guard.as_ref().and_then(|g| {
        run_git_probe(
            trimmed,
            &["-c", "core.quotepath=off", "status", "--porcelain"],
            512,
            false,
            g,
        )
    });
    let dirty = status.map(|s| !s.trim().is_empty()).unwrap_or(false);
    GitInfo {
        branch,
        dirty,
        ahead_behind: None,
        repo_root: Some(root),
        error: None,
    }
}

/// Information about an individual changed file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitFileChange {
    pub path: String,
    pub status: String,
    pub staged: bool,
    pub old_path: Option<String>,
    /// Lines added / removed (`git diff --numstat`). `None` when unknown or for a
    /// binary file, which has no line counts.
    #[serde(default)]
    pub additions: Option<u32>,
    #[serde(default)]
    pub deletions: Option<u32>,
}

/// Line counts per path from `git diff --numstat -z` output. A renamed or copied
/// entry is keyed by its new path; a binary file (`-\t-`) maps to `(None, None)`.
fn parse_numstat_z(out: &str) -> std::collections::HashMap<String, (Option<u32>, Option<u32>)> {
    let mut map = std::collections::HashMap::new();
    let mut fields = out.split('\0');
    while let Some(head) = fields.next() {
        let head = head.trim_start_matches(['\n', '\r']);
        if head.is_empty() {
            continue;
        }
        let mut cols = head.splitn(3, '\t');
        let (Some(add), Some(del), Some(path)) = (cols.next(), cols.next(), cols.next()) else {
            continue;
        };
        // Rename / copy: an empty path column, then the old and the new path.
        let path = if path.is_empty() {
            let _old = fields.next();
            match fields.next() {
                Some(new) => new.to_string(),
                None => break,
            }
        } else {
            path.to_string()
        };
        map.insert(path, (add.parse().ok(), del.parse().ok()));
    }
    map
}

/// Largest untracked file whose lines are counted (bigger ones show no count).
const UNTRACKED_COUNT_MAX_BYTES: u64 = 1_000_000;
/// Untracked files counted per refresh, so a huge untracked tree stays fast.
const UNTRACKED_COUNT_MAX_FILES: usize = 500;

/// Lines in an untracked text file (what its diff would add), or `None` for a binary,
/// a symlink, a large or an unreadable file.
fn count_untracked_lines(repo_dir: &str, rel_path: &str) -> Option<u32> {
    let full = Path::new(repo_dir).join(rel_path);
    let meta = std::fs::symlink_metadata(&full).ok()?;
    if !meta.is_file() || meta.len() > UNTRACKED_COUNT_MAX_BYTES {
        return None;
    }
    let bytes = std::fs::read(&full).ok()?;
    if bytes.contains(&0) {
        return None;
    }
    let mut lines = bytes.iter().filter(|b| **b == b'\n').count();
    if bytes.last().is_some_and(|b| *b != b'\n') {
        lines += 1;
    }
    u32::try_from(lines).ok()
}

/// Structured summary of all changes in the git repository (working tree, staged, untracked).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitChangesSummary {
    pub repo_root: String,
    pub branch: Option<String>,
    pub clean: bool,
    pub working_tree: Vec<GitFileChange>,
    pub staged: Vec<GitFileChange>,
    pub untracked: Vec<GitFileChange>,
    pub total_changes: usize,
}

/// Runs a safe, whitelisted git repository action (Phase D).
/// Supported actions: "fetch", "pull", "status", "status_porcelain", "diff", "diff_working", "diff_staged", "stage_all", "unstage_all".
/// Never uses shell string interpolation.
pub fn run_git_action(cwd: &str, action: &str) -> Result<String, String> {
    let (info, guard) = get_git_info_guarded(cwd);
    if info.repo_root.is_none() {
        return Err("Not a valid git repository".to_string());
    }
    let repo_dir = info.repo_root.unwrap();
    // The read-only actions are probes: they run with every repository filter driver off.
    let probe = |args: &[&str], allow_diff_exit: bool| -> Result<Option<String>, String> {
        let guard = guard.as_ref().ok_or(GIT_CONFIG_UNCHECKED)?;
        Ok(run_git_probe(
            &repo_dir,
            args,
            1_000_000,
            allow_diff_exit,
            guard,
        ))
    };
    // Status commands add -c core.quotepath=off so filenames with spaces
    // or non-ASCII bytes are not C-string quoted in the output.
    let result = match action {
        "fetch" => run_git_bounded(&repo_dir, &["fetch", "--all", "--prune"], 1_000_000, false),
        "pull" => run_git_bounded(&repo_dir, &["pull", "--ff-only"], 1_000_000, false),
        "status" => probe(&["-c", "core.quotepath=off", "status", "--short"], false)?,
        "status_porcelain" => probe(
            &[
                "-c",
                "core.quotepath=off",
                "status",
                "--porcelain=v1",
                "-uall",
            ],
            false,
        )?,
        "diff" => probe(&["diff", "HEAD"], true)?,
        "diff_working" => probe(&["diff"], true)?,
        "diff_staged" => probe(&["diff", "--cached"], true)?,
        "stage_all" => run_git_bounded(&repo_dir, &["add", "-A"], 1_000_000, false),
        "unstage_all" => {
            run_git_bounded(&repo_dir, &["restore", "--staged", "."], 1_000_000, false)
        }
        _ => return Err(format!("Unsupported git action '{}'", action)),
    };
    result.ok_or_else(|| format!("Git action '{}' failed", action))
}

fn validate_repo_rel_path<'a>(repo_root: &str, rel_path: &'a str) -> Result<&'a str, String> {
    let trimmed = rel_path.trim().trim_matches('"').trim_matches('\'');
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains('\0')
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
    {
        return Err("Invalid file path".to_string());
    }

    let p = Path::new(trimmed);
    let bytes = trimmed.as_bytes();
    let is_windows_drive = bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':';
    if is_windows_drive || p.is_absolute() {
        return Err("Absolute paths are not permitted".to_string());
    }

    let normalized = trimmed.replace('\\', "/");
    for part in normalized.split('/') {
        if part == ".." {
            return Err("Invalid relative path: directory traversal attempt".to_string());
        }
    }
    // `.` (or `./`) names the whole working tree: `git restore -- .` would discard everything.
    // Whole-tree actions have their own, explicit entry point (`run_git_action`).
    if normalized
        .split('/')
        .all(|part| part.is_empty() || part == ".")
    {
        return Err("Invalid file path".to_string());
    }

    for component in p.components() {
        match component {
            std::path::Component::Prefix(_)
            | std::path::Component::RootDir
            | std::path::Component::ParentDir => {
                return Err("Invalid relative path: directory traversal attempt".to_string());
            }
            _ => {}
        }
    }

    let canonical_root =
        std::fs::canonicalize(repo_root).unwrap_or_else(|_| Path::new(repo_root).to_path_buf());
    let full = Path::new(repo_root).join(trimmed);

    // If the path or a symlink exists, verify the canonical target remains within canonical_root
    if let Ok(c) = std::fs::canonicalize(&full) {
        if !c.starts_with(&canonical_root) {
            return Err("Path escapes repository root".to_string());
        }
    } else if let Ok(meta) = std::fs::symlink_metadata(&full) {
        if meta.file_type().is_symlink() {
            // Symlink exists but canonicalize failed (broken symlink). Check link target.
            if let Ok(target) = std::fs::read_link(&full) {
                let resolved = if target.is_absolute() {
                    target.clone()
                } else {
                    Path::new(repo_root).join(&target)
                };
                if let Ok(c) = std::fs::canonicalize(&resolved) {
                    if !c.starts_with(&canonical_root) {
                        return Err("Symlink escapes repository root".to_string());
                    }
                } else if resolved.is_absolute() || target.to_string_lossy().contains("..") {
                    return Err("Symlink escapes repository root".to_string());
                }
            }
        }
    }

    Ok(trimmed)
}

/// Retrieves git diff for the repository or a specific file (staged or unstaged).
pub fn get_git_diff(cwd: &str, rel_path: Option<&str>, staged: bool) -> Result<String, String> {
    let (info, guard) = get_git_info_guarded(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;
    let guard = guard.ok_or(GIT_CONFIG_UNCHECKED)?;
    let diff = |args: &[&str]| run_git_probe(&repo_dir, args, 1_000_000, true, &guard);

    if let Some(path) = rel_path {
        let valid_path = validate_repo_rel_path(&repo_dir, path)?;
        if staged {
            let res = diff(&["diff", "--cached", "--", valid_path]);
            return Ok(res.unwrap_or_default());
        }
        // Try normal unstaged diff
        let res = diff(&["diff", "--", valid_path]);
        if let Some(d) = res {
            if !d.is_empty() {
                return Ok(d);
            }
        }
        // If empty, check if untracked by diffing with /dev/null
        let full_path = Path::new(&repo_dir).join(valid_path);
        if full_path.is_file() {
            let no_index_res = diff(&["diff", "--no-index", "--", "/dev/null", valid_path]);
            if let Some(d) = no_index_res {
                if !d.is_empty() {
                    return Ok(d);
                }
            }
        }
        // Fallback to diff HEAD
        let head_res = diff(&["diff", "HEAD", "--", valid_path]);
        Ok(head_res.unwrap_or_default())
    } else if staged {
        let res = diff(&["diff", "--cached"]);
        Ok(res.unwrap_or_default())
    } else {
        let res = diff(&["diff"]);
        Ok(res.unwrap_or_default())
    }
}

/// Retrieves structured changes list (working tree, staged, untracked).
pub fn get_git_changes(cwd: &str) -> Result<GitChangesSummary, String> {
    let (info, guard) = get_git_info_guarded(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;
    let guard = guard.ok_or(GIT_CONFIG_UNCHECKED)?;
    let status_out = run_git_probe(
        &repo_dir,
        &[
            "-c",
            "core.quotepath=off",
            "status",
            "--porcelain=v1",
            "-uall",
        ],
        1_000_000,
        false,
        &guard,
    )
    .unwrap_or_default();

    let mut working_tree = Vec::new();
    let mut staged = Vec::new();
    let mut untracked = Vec::new();

    for line in status_out.lines() {
        let trimmed = line.trim_end();
        if trimmed.len() < 4 {
            continue;
        }
        let bytes = trimmed.as_bytes();
        let x = bytes[0] as char;
        let y = bytes[1] as char;
        let raw_path = trimmed[3..].trim();
        let (path, old_path) = if let Some(idx) = raw_path.find(" -> ") {
            (
                raw_path[idx + 4..].to_string(),
                Some(raw_path[..idx].to_string()),
            )
        } else {
            (raw_path.to_string(), None)
        };

        if x == '?' && y == '?' {
            untracked.push(GitFileChange {
                path,
                status: "U".to_string(),
                staged: false,
                old_path: None,
                additions: None,
                deletions: None,
            });
            continue;
        }

        if x != ' ' && x != '?' {
            staged.push(GitFileChange {
                path: path.clone(),
                status: x.to_string(),
                staged: true,
                old_path: old_path.clone(),
                additions: None,
                deletions: None,
            });
        }

        if y != ' ' && y != '?' {
            working_tree.push(GitFileChange {
                path,
                status: y.to_string(),
                staged: false,
                old_path,
                additions: None,
                deletions: None,
            });
        }
    }

    // Line counts for the file list. Best effort: a failed or slow probe only
    // leaves the counts empty.
    let numstat = |cached: bool| {
        let mut args = vec!["-c", "core.quotepath=off", "diff", "--numstat", "-z"];
        if cached {
            args.push("--cached");
        }
        run_git_probe(&repo_dir, &args, 1_000_000, true, &guard)
            .map(|out| parse_numstat_z(&out))
            .unwrap_or_default()
    };
    if !staged.is_empty() {
        let counts = numstat(true);
        for f in &mut staged {
            if let Some((a, d)) = counts.get(&f.path) {
                (f.additions, f.deletions) = (*a, *d);
            }
        }
    }
    if !working_tree.is_empty() {
        let counts = numstat(false);
        for f in &mut working_tree {
            if let Some((a, d)) = counts.get(&f.path) {
                (f.additions, f.deletions) = (*a, *d);
            }
        }
    }
    for f in untracked.iter_mut().take(UNTRACKED_COUNT_MAX_FILES) {
        if let Some(lines) = count_untracked_lines(&repo_dir, &f.path) {
            (f.additions, f.deletions) = (Some(lines), Some(0));
        }
    }

    let total = working_tree.len() + staged.len() + untracked.len();
    Ok(GitChangesSummary {
        repo_root: repo_dir,
        branch: info.branch,
        clean: total == 0,
        working_tree,
        staged,
        untracked,
        total_changes: total,
    })
}

/// Stages a specific file in the repository.
pub fn stage_git_file(cwd: &str, rel_path: &str) -> Result<String, String> {
    let info = get_git_info(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;
    let valid_path = validate_repo_rel_path(&repo_dir, rel_path)?;
    run_git_bounded(&repo_dir, &["add", "--", valid_path], 4096, false)
        .ok_or_else(|| format!("Failed to stage '{}'", valid_path))
}

/// Unstages a specific file in the repository.
pub fn unstage_git_file(cwd: &str, rel_path: &str) -> Result<String, String> {
    let info = get_git_info(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;
    let valid_path = validate_repo_rel_path(&repo_dir, rel_path)?;
    // Try restore --staged first, fallback to reset HEAD
    if let Some(res) = run_git_bounded(
        &repo_dir,
        &["restore", "--staged", "--", valid_path],
        4096,
        false,
    ) {
        return Ok(res);
    }
    run_git_bounded(&repo_dir, &["reset", "HEAD", "--", valid_path], 4096, false)
        .ok_or_else(|| format!("Failed to unstage '{}'", valid_path))
}

/// Discards uncommitted changes to a file (restoring tracked file or removing untracked file).
pub fn discard_git_file(cwd: &str, rel_path: &str) -> Result<String, String> {
    let info = get_git_info(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;
    let valid_path = validate_repo_rel_path(&repo_dir, rel_path)?;
    let full = Path::new(&repo_dir).join(valid_path);

    // If file is untracked, remove it from disk safely within repo_root
    let status_out = run_git_bounded(
        &repo_dir,
        &[
            "-c",
            "core.quotepath=off",
            "status",
            "--porcelain=v1",
            "--",
            valid_path,
        ],
        4096,
        false,
    )
    .unwrap_or_default();
    if status_out.starts_with("??") {
        if full.is_file() {
            std::fs::remove_file(&full)
                .map_err(|e| format!("Failed to delete untracked file: {}", e))?;
            return Ok(format!("Removed {}", valid_path));
        } else if full.is_dir() {
            std::fs::remove_dir_all(&full)
                .map_err(|e| format!("Failed to delete untracked directory: {}", e))?;
            return Ok(format!("Removed {}", valid_path));
        }
    }

    // Tracked file: restore working copy
    if let Some(res) = run_git_bounded(&repo_dir, &["restore", "--", valid_path], 4096, false) {
        return Ok(res);
    }
    run_git_bounded(
        &repo_dir,
        &["checkout", "HEAD", "--", valid_path],
        4096,
        false,
    )
    .ok_or_else(|| format!("Failed to discard changes in '{}'", valid_path))
}

/// A small read-only probe (`rev-parse`, `branch`, `symbolic-ref`): none of these reads file
/// contents, so no filter override is needed, only the probe hardening.
fn run_git(cwd: &str, args: &[&str]) -> Option<String> {
    run_git_probe(cwd, args, 512, false, &ProbeGuard::default())
}

/// True when a `git` executable resolves on PATH (or via well-known
/// install locations). Used to distinguish "git missing" from "not a repo".
///
/// Step 9 perf: the PATH scan (stat per directory) ran on EVERY git probe,
/// so each footer refresh paid it N times for N panes. The result is cached
/// process-wide — a mid-process git install/uninstall takes effect on the
/// next app restart, or right after [`forget_git_availability`] (the dependency
/// setup calls it when the user re-checks after installing Git). Path validation
/// elsewhere is untouched.
fn git_binary_available() -> bool {
    use std::sync::atomic::Ordering;
    match GIT_AVAILABLE.load(Ordering::Relaxed) {
        GIT_YES => true,
        GIT_NO => false,
        _ => {
            let found = git_binary_available_uncached();
            GIT_AVAILABLE.store(if found { GIT_YES } else { GIT_NO }, Ordering::Relaxed);
            found
        }
    }
}

const GIT_UNKNOWN: u8 = 0;
const GIT_YES: u8 = 1;
const GIT_NO: u8 = 2;
static GIT_AVAILABLE: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(GIT_UNKNOWN);

/// Drops the cached "is git installed" answer, so the next probe looks again.
pub fn forget_git_availability() {
    GIT_AVAILABLE.store(GIT_UNKNOWN, std::sync::atomic::Ordering::Relaxed);
}

/// The `PATH` git is looked up on and started with: this process's `PATH` plus the
/// directories recorded after startup (Unix, see `kai_cli::spawn_path_with_extras`),
/// such as Homebrew's after the user installed Git through the dependency setup.
fn git_search_path() -> Option<String> {
    crate::kai_cli::spawn_path_with_extras().or_else(|| std::env::var("PATH").ok())
}

fn git_binary_available_uncached() -> bool {
    if let Some(path_env) = git_search_path() {
        for dir in std::env::split_paths(&path_env) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join("git");
            if candidate.is_file() {
                #[cfg(not(target_os = "windows"))]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if let Ok(md) = candidate.metadata() {
                        if md.permissions().mode() & 0o111 != 0 {
                            return true;
                        }
                        continue;
                    }
                }
                #[cfg(target_os = "windows")]
                {
                    return true;
                }
            }
            #[cfg(target_os = "windows")]
            {
                for ext in ["git.exe", "git.cmd", "git.bat"] {
                    if dir.join(ext).is_file() {
                        return true;
                    }
                }
            }
        }
    }
    // Absolute fallbacks (bounded, fixed set — never user input).
    for abs in [
        "/usr/bin/git",
        "/usr/local/bin/git",
        "/opt/homebrew/bin/git",
        "/snap/bin/git",
    ] {
        if Path::new(abs).is_file() {
            return true;
        }
    }
    false
}

/// Global options prepended to every git invocation Kai makes in a user-chosen
/// folder (every probe and action goes through [`run_git_bounded`]).
///
/// Git honours the folder's own `.git/config`. `core.fsmonitor` names a program
/// git executes on `status`, so merely `cd`-ing into a downloaded or unpacked
/// repository that ships a crafted config would run attacker code (reproduced
/// with git 2.43: `core.fsmonitor='sh -c "echo pwned > ../pwned.txt"'` plus
/// `git status` creates the file). Forcing it off disables that vector.
const GIT_HARDENING_ARGS: [&str; 2] = ["-c", "core.fsmonitor=false"];

/// Extra options for Kai's automatic, read-only probes (`rev-parse`, `branch`, `config`,
/// `status`, `diff`): they never need the network, so every transport is refused. In a partial
/// clone, a probe that meets a missing object would otherwise fetch it from the promisor
/// remote, and the repository's own config picks the program that fetch runs
/// (`remote.<name>.uploadpack`, `core.sshCommand`; reproduced with git 2.43: a plain
/// `git diff` ran a planted `uploadpack`). `GIT_NO_LAZY_FETCH` is set too (git 2.44+).
const GIT_PROBE_ARGS: [&str; 2] = ["-c", "protocol.allow=never"];

/// Error for a probe refused because the repository's filter config could not be checked.
const GIT_CONFIG_UNCHECKED: &str = "This repository's Git configuration could not be checked";

/// Longest `filter.*` config listing read; a longer one is refused rather than half-read.
const FILTER_SCAN_MAX_CHARS: usize = 64 * 1024;

/// Most bytes of filter overrides put on one command line (Windows caps a whole command line
/// at 32 767 characters). More is refused rather than cut short.
const FILTER_OVERRIDES_MAX_BYTES: usize = 16 * 1024;

/// The settings of a filter driver git acts on (`convert.c`).
const FILTER_KEYS: [&str; 4] = ["clean", "smudge", "process", "required"];

/// Config overrides that stop a probe from running a filter driver the repository defines
/// (SEC2-01).
///
/// A folder's `.gitattributes` picks a driver (`* filter=x`) and its `.git/config` says what
/// `x` runs. `status` and `diff` run the clean filter (or the long-running `process` filter)
/// on every file whose stat data changed, which is every file of a freshly unpacked
/// repository, so just opening such a folder ran its program.
///
/// Drivers set up only in the user's own system or global config (Git LFS) are trusted and
/// keep working. For every driver that a repository scope (`local`, `worktree`, or a scope git
/// does not name) touches, `clean`, `smudge` and `process` are forced back to their trusted
/// value or to empty (no filter), and `required` to its trusted value or `false`: a required
/// filter with no command makes git abort instead. An empty `process` alone already switches
/// the whole driver off (git uses `clean`/`smudge` only while `process` is unset, and `-c`
/// cannot unset a key), so a trusted driver the repository also defines keeps working only
/// through a trusted `process` (Git LFS has one); one with only `clean`/`smudge` is off.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct ProbeGuard {
    /// `-c`, `filter.<driver>.<key>=<value>` pairs.
    config_args: Vec<String>,
}

/// One `filter.<driver>.<key>` entry of `git config --null --get-regexp` output.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FilterConfigEntry {
    /// Set in the user's system or global config, or on the command line / environment.
    trusted: bool,
    driver: String,
    key: String,
    value: String,
}

/// Works out the [`ProbeGuard`] for the repository at `cwd`, or `None` when its config cannot
/// be read and checked: callers then skip every probe that can run a filter.
fn probe_guard(cwd: &str) -> Option<ProbeGuard> {
    let scan = |show_scope: bool| {
        let mut args = vec!["config", "--includes", "--null"];
        if show_scope {
            args.push("--show-scope");
        }
        args.extend_from_slice(&["--get-regexp", r"^filter\."]);
        // Exit code 1 means there is no `filter.*` key at all.
        run_git_probe(
            cwd,
            &args,
            FILTER_SCAN_MAX_CHARS,
            true,
            &ProbeGuard::default(),
        )
    };
    // `--show-scope` needs git 2.26; without it no driver can be trusted.
    let entries = match scan(true) {
        Some(out) => parse_filter_config(&out, true)?,
        None => parse_filter_config(&scan(false)?, false)?,
    };
    Some(ProbeGuard {
        config_args: filter_overrides(&entries)?,
    })
}

/// Parses `git config --null [--show-scope] --get-regexp '^filter\.'` output: entries of
/// `[<scope>\0]<key>\n<value>\0`, or `[<scope>\0]<key>\0` for a key with no value (a bare
/// boolean). `None` when the output is cut short or not in that shape.
fn parse_filter_config(out: &str, with_scope: bool) -> Option<Vec<FilterConfigEntry>> {
    if out.chars().count() >= FILTER_SCAN_MAX_CHARS {
        return None;
    }
    let mut fields = out.split('\0');
    let mut entries = Vec::new();
    loop {
        let trusted = if with_scope {
            match fields.next() {
                None | Some("") => break,
                Some(scope) => matches!(scope, "system" | "global" | "command"),
            }
        } else {
            false
        };
        let item = match fields.next() {
            Some(item) if !item.is_empty() => item,
            // A scope with no entry after it: not git's format.
            _ if with_scope => return None,
            _ => break,
        };
        let (name, value) = item.split_once('\n').unwrap_or((item, "true"));
        let rest = name.strip_prefix("filter.")?;
        // `filter.<key>` with no driver name defines no driver.
        let Some((driver, key)) = rest.rsplit_once('.') else {
            continue;
        };
        entries.push(FilterConfigEntry {
            trusted,
            driver: driver.to_string(),
            key: key.to_ascii_lowercase(),
            value: value.to_string(),
        });
    }
    Some(entries)
}

/// The `-c` overrides for [`ProbeGuard`]; `None` when a driver cannot be switched off.
fn filter_overrides(entries: &[FilterConfigEntry]) -> Option<Vec<String>> {
    let mut untrusted: Vec<&str> = entries
        .iter()
        .filter(|e| !e.trusted)
        .map(|e| e.driver.as_str())
        .collect();
    untrusted.sort_unstable();
    untrusted.dedup();
    let mut args = Vec::new();
    for driver in untrusted {
        // `-c` splits `key=value` at the first `=`, so a driver whose name holds one cannot be
        // named there, nor switched off. Refuse to probe rather than let it run.
        if driver.contains('=') {
            return None;
        }
        for key in FILTER_KEYS {
            let trusted = entries
                .iter()
                .rev()
                .find(|e| e.trusted && e.driver == driver && e.key == key)
                .map(|e| e.value.as_str());
            let value = trusted.unwrap_or(if key == "required" { "false" } else { "" });
            args.push("-c".to_string());
            args.push(format!("filter.{driver}.{key}={value}"));
        }
    }
    if args.iter().map(String::len).sum::<usize>() > FILTER_OVERRIDES_MAX_BYTES {
        return None;
    }
    Some(args)
}

/// Full argument list for one probe: [`git_command_args`] over the probe options, the guard's
/// filter overrides and the caller's arguments. `status` and `diff` also get
/// `--ignore-submodules=dirty`: checking a submodule's work tree runs `git status` inside it,
/// under the submodule's own config, whose filter drivers the guard has not seen. A submodule
/// moved to another commit still shows as changed.
fn git_probe_command_args(args: &[&str], guard: &ProbeGuard) -> Vec<String> {
    let mut with_guard: Vec<&str> = GIT_PROBE_ARGS.to_vec();
    with_guard.extend(guard.config_args.iter().map(String::as_str));
    with_guard.extend_from_slice(args);
    let mut out = git_command_args(&with_guard);
    let mut sub = 0;
    while sub < out.len() && out[sub] == "-c" {
        sub += 2;
    }
    if matches!(out.get(sub).map(String::as_str), Some("status" | "diff")) {
        out.insert(sub + 1, "--ignore-submodules=dirty".to_string());
    }
    out
}

/// Builds the full argument list for one git invocation: the hardening options,
/// then the caller's arguments; `diff` additionally gets `--no-ext-diff
/// --no-textconv` so a repository's `diff.external` / `diff.<driver>.textconv`
/// programs never run either.
///
/// Automatic probes add [`GIT_PROBE_ARGS`] and a [`ProbeGuard`] on top (see
/// [`run_git_probe`]). Actions the user asks for (stage, discard, fetch, pull) run the
/// repository's filters, hooks and transports as plain git would (documented in SECURITY.md).
fn git_command_args(args: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = GIT_HARDENING_ARGS.iter().map(|a| a.to_string()).collect();
    let mut i = 0;
    // The subcommand is the first argument that is not a global `-c key=value` pair.
    while i < args.len() && args[i] == "-c" {
        i += 2;
    }
    let sub = i.min(args.len());
    out.extend(args[..sub].iter().map(|a| a.to_string()));
    if let Some(subcommand) = args.get(sub) {
        out.push(subcommand.to_string());
        if *subcommand == "diff" {
            out.push("--no-ext-diff".to_string());
            out.push("--no-textconv".to_string());
        }
        out.extend(args[sub + 1..].iter().map(|a| a.to_string()));
    }
    out
}

fn run_git_bounded(
    cwd: &str,
    args: &[&str],
    max_chars: usize,
    allow_diff_exit: bool,
) -> Option<String> {
    spawn_git(
        cwd,
        git_command_args(args),
        false,
        max_chars,
        allow_diff_exit,
    )
}

/// Runs one automatic, read-only probe with the probe hardening and `guard`'s filter
/// overrides (see [`git_probe_command_args`]).
fn run_git_probe(
    cwd: &str,
    args: &[&str],
    max_chars: usize,
    allow_diff_exit: bool,
    guard: &ProbeGuard,
) -> Option<String> {
    spawn_git(
        cwd,
        git_probe_command_args(args, guard),
        true,
        max_chars,
        allow_diff_exit,
    )
}

fn spawn_git(
    cwd: &str,
    full_args: Vec<String>,
    probe: bool,
    max_chars: usize,
    allow_diff_exit: bool,
) -> Option<String> {
    let mut c = Command::new("git");
    // Directories added after startup (Unix) must reach the lookup of `git` itself too.
    if let Some(path) = crate::kai_cli::spawn_path_with_extras() {
        c.env("PATH", path);
    }
    if probe {
        c.env("GIT_NO_LAZY_FETCH", "1");
    }
    c.current_dir(cwd)
        .args(full_args)
        // Background probes must not take `index.lock` just to refresh the
        // index: it can make the user's own concurrent `git commit` in the same
        // repository fail with "index.lock exists".
        .env("GIT_OPTIONAL_LOCKS", "0")
        // Paths are file names, not patterns: without this a file called `[id].tsx` also
        // matches `i.tsx` and `d.tsx`, and `:(top)`/`*` style magic in a path means something
        // else than the file the user clicked.
        .env("GIT_LITERAL_PATHSPECS", "1")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        // stderr is never consumed (diagnostics use exit status + stdout
        // only). Piping it without a drain thread risks deadlock when git
        // writes >64 KiB of warnings (large repos, index churn), stalling
        // the probe until the 8 s timeout. Discard it instead.
        .stderr(std::process::Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x08000000);
    }

    let mut child = c.spawn().ok()?;
    let mut stdout_pipe = child.stdout.take();
    // Buffer at most 4 bytes per kept char (UTF-8 worst case): a giant diff
    // (generated/minified/lock files) must not balloon process memory just to
    // be truncated to `max_chars` below. The remainder is still drained into
    // a sink so git never blocks on a full pipe and exits normally.
    let max_bytes = max_chars.saturating_mul(4).saturating_add(4);
    let stdout_handle = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        if let Some(ref mut pipe) = stdout_pipe {
            let mut limited = pipe.by_ref().take(max_bytes as u64);
            let _ = limited.read_to_end(&mut buf);
            let _ = std::io::copy(pipe, &mut std::io::sink());
        }
        buf
    });

    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let mut exited = false;
    // Short first polls (most probes finish in a few ms) backing off to 25 ms
    // so a slow git still costs almost no CPU.
    let mut poll_ms: u64 = 2;
    while std::time::Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(_)) => {
                exited = true;
                break;
            }
            Ok(None) => {
                std::thread::sleep(Duration::from_millis(poll_ms));
                poll_ms = (poll_ms * 2).min(25);
            }
            Err(_) => break,
        }
    }

    if !exited {
        let _ = child.kill();
        let _ = child.wait();
        let _ = stdout_handle.join();
        return None;
    }

    let status = child.wait().ok()?;
    let stdout_bytes = stdout_handle.join().unwrap_or_default();
    let success = status.success() || (allow_diff_exit && status.code() == Some(1));
    if !success {
        return None;
    }
    let text = String::from_utf8_lossy(&stdout_bytes);
    let trimmed = text.trim_end();
    if trimmed.is_empty() {
        Some(String::new())
    } else {
        Some(trimmed.chars().take(max_chars).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_invalid_dir_returns_error_not_panic() {
        let _env = crate::test_support::lock_test_env();
        let info = get_git_info("/non_existent_dir_xyz_9999");
        assert!(info.branch.is_none());
        assert!(info.error.is_some());
    }

    #[test]
    fn test_tmp_dir_is_not_repo_or_returns_gracefully() {
        let _env = crate::test_support::lock_test_env();
        let dir = std::env::temp_dir().to_string_lossy().to_string();
        let info = get_git_info(&dir);
        // Must not panic; either error or valid branch.
        assert!(info.branch.is_none() || info.branch.is_some());
    }

    #[test]
    fn test_run_git_action_validation() {
        let _env = crate::test_support::lock_test_env();
        assert!(run_git_action("/non_existent_dir_xyz", "status").is_err());
        let current = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert!(run_git_action(&current, "invalid_action").is_err());
    }

    fn init_repo_with_commit(dir: &std::path::Path) {
        let run = |args: &[&str]| {
            std::process::Command::new("git")
                .current_dir(dir)
                .args(args)
                .output()
                .expect("git command")
        };
        assert!(run(&["init"]).status.success());
        assert!(run(&["config", "user.email", "t@t.t"]).status.success());
        assert!(run(&["config", "user.name", "t"]).status.success());
        assert!(run(&["config", "core.autocrlf", "false"]).status.success());
        std::fs::write(dir.join("f.txt"), "hello\n").unwrap();
        assert!(run(&["add", "f.txt"]).status.success());
        assert!(run(&["commit", "-m", "init"]).status.success());
    }

    #[test]
    fn test_validate_repo_rel_path_rejects_whole_tree_paths() {
        let _env = crate::test_support::lock_test_env();
        let root = std::env::temp_dir().to_string_lossy().to_string();
        for bad in [".", "./", ".//", "./.", ".\\", " . "] {
            assert!(
                validate_repo_rel_path(&root, bad).is_err(),
                "{bad:?} must be refused"
            );
        }
        assert!(validate_repo_rel_path(&root, "./src/a.rs").is_ok());
        assert!(validate_repo_rel_path(&root, "[id].tsx").is_ok());
    }

    #[test]
    fn test_paths_are_literal_not_patterns() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-git-literal-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        // `[id].tsx` is a glob that also matches `i.tsx` and `d.tsx`: three tracked files,
        // all modified, of which only the first is the one the user picked.
        let git = |args: &[&str]| {
            assert!(std::process::Command::new("git")
                .current_dir(&base)
                .args(args)
                .output()
                .unwrap()
                .status
                .success());
        };
        for name in ["[id].tsx", "i.tsx", "d.tsx"] {
            std::fs::write(base.join(name), "one\n").unwrap();
        }
        git(&["add", "-A"]);
        git(&["commit", "-m", "files"]);
        for name in ["[id].tsx", "i.tsx", "d.tsx"] {
            std::fs::write(base.join(name), "two\n").unwrap();
        }
        let dir = base.to_string_lossy().to_string();
        let staged = || {
            let out = std::process::Command::new("git")
                .current_dir(&base)
                .args(["diff", "--cached", "--name-only"])
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };

        stage_git_file(&dir, "[id].tsx").expect("stage");
        assert_eq!(staged(), "[id].tsx", "only the named file");

        // Whole-tree actions still work (the folder they name is not a pattern).
        run_git_action(&dir, "stage_all").expect("stage all");
        assert!(staged().contains("i.tsx"));
        assert!(staged().contains("d.tsx"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_git_command_args_harden_every_invocation() {
        // fsmonitor is always forced off, ahead of the caller's own -c options.
        assert_eq!(
            git_command_args(&["status", "--porcelain"]),
            ["-c", "core.fsmonitor=false", "status", "--porcelain"]
        );
        assert_eq!(
            git_command_args(&["-c", "core.quotepath=off", "status", "--short"]),
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.quotepath=off",
                "status",
                "--short"
            ]
        );
        // diff never runs external diff / textconv programs.
        assert_eq!(
            git_command_args(&["diff", "--cached", "--", "a.txt"]),
            [
                "-c",
                "core.fsmonitor=false",
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--cached",
                "--",
                "a.txt"
            ]
        );
        // A path that merely equals "diff" after `--` is not a subcommand.
        assert_eq!(
            git_command_args(&["restore", "--", "diff"]),
            ["-c", "core.fsmonitor=false", "restore", "--", "diff"]
        );
        assert_eq!(
            git_command_args(&[]),
            ["-c", "core.fsmonitor=false"],
            "no arguments must not panic"
        );
    }

    /// Security regression (SEC-03): a repository whose config sets
    /// `core.fsmonitor` must not get that command executed by Kai's probes.
    #[test]
    fn test_repo_fsmonitor_command_is_not_executed_by_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-fsmon-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo_with_commit(&repo);
        let marker = base.join("pwned.txt");
        let git = |args: &[&str]| {
            std::process::Command::new("git")
                .current_dir(&repo)
                .args(args)
                .output()
                .expect("git")
        };
        assert!(git(&[
            "config",
            "core.fsmonitor",
            "sh -c \"echo pwned > ../pwned.txt; exit 0\""
        ])
        .status
        .success());

        // Control (the premise): plain git honours the repo config and runs it.
        // Newer git releases may refuse; then there is nothing to defend against.
        let _ = git(&["status", "--porcelain"]);
        let premise_holds = marker.exists();
        let _ = std::fs::remove_file(&marker);

        let dir = repo.to_string_lossy().to_string();
        let info = get_git_info(&dir);
        assert!(
            info.error.is_none(),
            "probe must still work: {:?}",
            info.error
        );
        assert!(info.branch.is_some());
        assert!(run_git_action(&dir, "status").is_ok());
        assert!(run_git_action(&dir, "diff_working").is_ok());
        assert!(
            !marker.exists(),
            "core.fsmonitor from the repository config was executed by a Kai git probe"
        );
        if !premise_holds {
            eprintln!("note: this git does not run the planted fsmonitor on plain `status`");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_branch_dirty_and_detached_head() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-git-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        let dir = base.to_string_lossy().to_string();

        // Clean tree on a branch.
        let clean = get_git_info(&dir);
        assert!(clean.error.is_none());
        assert!(clean.branch.is_some());
        assert!(!clean.dirty);

        // Untracked file => dirty.
        std::fs::write(base.join("new.txt"), "x").unwrap();
        assert!(get_git_info(&dir).dirty);
        std::fs::remove_file(base.join("new.txt")).unwrap();

        // Modified tracked file => dirty.
        std::fs::write(base.join("f.txt"), "changed\n").unwrap();
        assert!(get_git_info(&dir).dirty);
        // Restore.
        std::process::Command::new("git")
            .current_dir(&base)
            .args(["checkout", "--", "f.txt"])
            .output()
            .unwrap();

        // Deleted tracked file => dirty.
        std::fs::remove_file(base.join("f.txt")).unwrap();
        assert!(get_git_info(&dir).dirty);

        // Detached HEAD reports detached@sha, not bare HEAD.
        std::process::Command::new("git")
            .current_dir(&base)
            .args(["checkout", "--detach", "HEAD"])
            .output()
            .unwrap();
        let det = get_git_info(&dir);
        let b = det.branch.expect("branch in detached HEAD");
        assert!(
            b.starts_with("detached@") || b == "detached HEAD",
            "unexpected detached branch label: {}",
            b
        );

        let _ = std::fs::remove_dir_all(&base);

        // Fresh repo with 0 commits must still report repo_root and branch
        let empty_base = std::env::temp_dir().join(format!("kai-git-empty-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&empty_base);
        std::fs::create_dir_all(&empty_base).unwrap();
        assert!(std::process::Command::new("git")
            .current_dir(&empty_base)
            .arg("init")
            .output()
            .unwrap()
            .status
            .success());
        let empty_info = get_git_info(&empty_base.to_string_lossy());
        assert!(empty_info.error.is_none());
        assert!(empty_info.repo_root.is_some());
        assert!(empty_info.branch.is_some());
        let _ = std::fs::remove_dir_all(&empty_base);
    }

    #[test]
    fn test_large_repo_status_is_bounded() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let cwd = std::env::current_dir()
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let info = get_git_info(&cwd);
        // Must not panic and branch strings stay bounded.
        if let Some(b) = info.branch {
            assert!(b.len() <= 512);
        }
    }

    #[test]
    fn test_git_changes_and_diff_lifecycle() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-git-lifecycle-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        let dir = base.to_string_lossy().to_string();

        // 1. Initially clean
        let initial = get_git_changes(&dir).expect("get_git_changes");
        assert!(initial.clean);
        assert_eq!(initial.total_changes, 0);

        // 2. Add an untracked file and modify existing file
        std::fs::write(base.join("untracked.txt"), "hello untracked\n").unwrap();
        std::fs::write(base.join("f.txt"), "modified f content\n").unwrap();

        let changes = get_git_changes(&dir).expect("get_git_changes after edit");
        assert!(!changes.clean);
        assert_eq!(changes.total_changes, 2);
        assert_eq!(changes.untracked.len(), 1);
        assert_eq!(changes.working_tree.len(), 1);

        // 3. Diff for modified file contains modified content
        let diff = get_git_diff(&dir, Some("f.txt"), false).expect("get_git_diff");
        assert!(diff.contains("modified f content"));

        // 4. Diff for untracked file contains new content
        let untracked_diff =
            get_git_diff(&dir, Some("untracked.txt"), false).expect("untracked diff");
        assert!(untracked_diff.contains("hello untracked"));

        // 5. Stage modified file
        stage_git_file(&dir, "f.txt").expect("stage f.txt");
        let staged_changes = get_git_changes(&dir).expect("changes after staging");
        assert_eq!(staged_changes.staged.len(), 1);

        // 6. Unstage file
        unstage_git_file(&dir, "f.txt").expect("unstage f.txt");
        let unstaged_changes = get_git_changes(&dir).expect("changes after unstaging");
        assert_eq!(unstaged_changes.staged.len(), 0);
        assert_eq!(unstaged_changes.working_tree.len(), 1);

        // 7. Discard changes on modified file
        discard_git_file(&dir, "f.txt").expect("discard f.txt");
        assert_eq!(
            std::fs::read_to_string(base.join("f.txt"))
                .unwrap()
                .replace("\r\n", "\n"),
            "hello\n"
        );

        // 8. Discard untracked file removes it
        discard_git_file(&dir, "untracked.txt").expect("discard untracked");
        assert!(!base.join("untracked.txt").exists());

        // 9. Clean again
        let final_changes = get_git_changes(&dir).expect("final changes");
        assert!(final_changes.clean);

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_validate_repo_rel_path_traversal_attacks() {
        let _env = crate::test_support::lock_test_env();
        let temp_dir = std::env::temp_dir().join(format!("kai_git_sec_{}", uuid::Uuid::new_v4()));
        let _ = std::fs::create_dir_all(&temp_dir);
        let repo_root = temp_dir.to_string_lossy().to_string();

        // 1. Directory traversal via ..
        assert!(validate_repo_rel_path(&repo_root, "../outside.txt").is_err());
        assert!(validate_repo_rel_path(&repo_root, "src/../../outside.txt").is_err());
        assert!(validate_repo_rel_path(&repo_root, "..\\outside.txt").is_err());

        // 2. Absolute paths
        assert!(validate_repo_rel_path(&repo_root, "/etc/passwd").is_err());
        assert!(validate_repo_rel_path(&repo_root, "/var/log/syslog").is_err());
        assert!(validate_repo_rel_path(&repo_root, "C:\\Windows\\System32").is_err());

        // 3. Flags and command injection indicators
        assert!(validate_repo_rel_path(&repo_root, "--all").is_err());
        assert!(validate_repo_rel_path(&repo_root, "-f").is_err());

        // 4. Null bytes
        assert!(validate_repo_rel_path(&repo_root, "file.txt\0payload").is_err());

        // 5. Empty or whitespace
        assert!(validate_repo_rel_path(&repo_root, "").is_err());
        assert!(validate_repo_rel_path(&repo_root, "   ").is_err());

        // 6. Valid relative path succeeds
        assert_eq!(
            validate_repo_rel_path(&repo_root, "src/index.ts").unwrap(),
            "src/index.ts"
        );

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_unborn_branch_reports_repo_and_branch() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-git-unborn-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        assert!(std::process::Command::new("git")
            .current_dir(&base)
            .arg("init")
            .output()
            .unwrap()
            .status
            .success());
        let info = get_git_info(&base.to_string_lossy());
        assert!(
            info.error.is_none(),
            "unborn repo must not error: {:?}",
            info.error
        );
        assert!(info.repo_root.is_some());
        assert!(info.branch.is_some());
        assert!(!info.dirty);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_worktree_nested_and_unusual_paths() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-git-edge-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        let dir = base.to_string_lossy().to_string();

        // Nested repository: inner init wins over outer.
        let nested = base.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        assert!(std::process::Command::new("git")
            .current_dir(&nested)
            .arg("init")
            .output()
            .unwrap()
            .status
            .success());
        let nested_info = get_git_info(&nested.to_string_lossy());
        assert!(nested_info.error.is_none());
        let nested_root = std::fs::canonicalize(&nested)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let reported_root = std::fs::canonicalize(nested_info.repo_root.unwrap())
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert_eq!(reported_root, nested_root);

        // Linked worktree resolves to its own root and stays queryable.
        let wt = base
            .parent()
            .unwrap()
            .join(format!("kai-git-wt-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&wt);
        let wt_out = std::process::Command::new("git")
            .current_dir(&base)
            .args(["worktree", "add", "--detach", wt.to_str().unwrap()])
            .output()
            .unwrap();
        if wt_out.status.success() {
            let wt_info = get_git_info(&wt.to_string_lossy());
            assert!(wt_info.error.is_none());
            assert!(wt_info.repo_root.is_some());
            let _ = std::process::Command::new("git")
                .current_dir(&base)
                .args(["worktree", "remove", "--force", wt.to_str().unwrap()])
                .output();
        }
        let _ = std::fs::remove_dir_all(&wt);

        // Unusual paths: spaces + unicode, untracked + modified => dirty.
        std::fs::write(base.join("sp ace ünïcode.txt"), "x\n").unwrap();
        assert!(get_git_info(&dir).dirty);
        let changes = get_git_changes(&dir).expect("changes with unusual path");
        assert!(changes.untracked.iter().any(|f| f.path.contains("sp ace")));
        std::fs::remove_file(base.join("sp ace ünïcode.txt")).unwrap();

        // Deleted tracked file is dirty and surfaced as a working-tree deletion.
        std::fs::remove_file(base.join("f.txt")).unwrap();
        assert!(get_git_info(&dir).dirty);
        let del = get_git_changes(&dir).expect("changes after delete");
        assert!(del
            .working_tree
            .iter()
            .any(|f| f.path == "f.txt" && f.status == "D"));

        // Inaccessible / missing taxonomy never panics.
        assert!(get_git_info("/non_existent_dir_xyz_9999").error.is_some());
        assert!(get_git_info("").error.is_some());
        assert!(get_git_info("bad\0dir").error.is_some());
        let file_as_dir = base.join("nested");
        let _ = std::fs::write(base.join("plain.txt"), "p");
        assert!(get_git_info(&base.join("plain.txt").to_string_lossy())
            .error
            .is_some());
        let _ = std::fs::remove_file(base.join("plain.txt"));
        let _ = file_as_dir;

        let _ = std::fs::remove_dir_all(&base);
    }

    /// A repository with many untracked files: the footer probe and the changes list
    /// stay correct. Functional only; the time it takes is the perf-tier test below.
    fn large_repo_fixture(tag: &str) -> std::path::PathBuf {
        let base = std::env::temp_dir().join(format!("kai-git-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        for i in 0..200 {
            let _ = std::fs::write(base.join(format!("bulk-{}.txt", i)), "bulk\n");
        }
        base
    }

    #[test]
    fn test_large_repo_changes_stay_bounded() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = large_repo_fixture("large");
        let dir = base.to_string_lossy().to_string();
        let info = get_git_info(&dir);
        assert!(info.dirty);
        let changes = get_git_changes(&dir).expect("large changes");
        assert_eq!(changes.untracked.len(), 200);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Perf tier (CI2-07): the same probe and listing within 8 s. Passes in about 3 s on
    /// an idle development machine; failed under machine load inside the normal suite, so
    /// it runs only when asked for (`npm run test:perf`, docs/TESTING.md).
    #[test]
    #[ignore = "perf tier: wall-clock threshold; run with npm run test:perf"]
    fn perf_large_repo_changes_listing() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        const LIMIT: std::time::Duration = std::time::Duration::from_secs(8);
        let base = large_repo_fixture("large-perf");
        let dir = base.to_string_lossy().to_string();
        let start = std::time::Instant::now();
        let info = get_git_info(&dir);
        let changes = get_git_changes(&dir).expect("large changes");
        let elapsed = start.elapsed();
        assert!(info.dirty);
        assert_eq!(changes.untracked.len(), 200);
        println!("perf: git probe + changes listing (200 untracked files): {elapsed:?} (limit {LIMIT:?})");
        assert!(elapsed < LIMIT, "took {elapsed:?}, limit {LIMIT:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn test_symlink_escape_rejected_by_git_validation() {
        let _env = crate::test_support::lock_test_env();
        let temp_dir = std::env::temp_dir().join(format!("kai_git_sym_{}", uuid::Uuid::new_v4()));
        let repo_dir = temp_dir.join("repo");
        let outside_dir = temp_dir.join("outside");
        let _ = std::fs::create_dir_all(&repo_dir);
        let _ = std::fs::create_dir_all(&outside_dir);

        let secret_file = outside_dir.join("secret.txt");
        let _ = std::fs::write(&secret_file, "SECRET_DATA");

        #[cfg(unix)]
        {
            let symlink_path = repo_dir.join("leaked_link.txt");
            let _ = std::os::unix::fs::symlink(&secret_file, &symlink_path);
            let repo_str = repo_dir.to_string_lossy().to_string();
            let res = validate_repo_rel_path(&repo_str, "leaked_link.txt");
            assert!(
                res.is_err(),
                "Symlink pointing outside repo root must be rejected"
            );
        }

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_parse_numstat_z_counts_text_binary_and_renames() {
        let out = "3\t1\tsrc/a.ts\0-\t-\tlogo.png\x002\t0\t\0old name.txt\0new name.txt\0";
        let map = parse_numstat_z(out);
        assert_eq!(map.get("src/a.ts"), Some(&(Some(3), Some(1))));
        assert_eq!(map.get("logo.png"), Some(&(None, None)));
        assert_eq!(map.get("new name.txt"), Some(&(Some(2), Some(0))));
        assert!(!map.contains_key("old name.txt"));
        assert!(parse_numstat_z("").is_empty());
    }

    #[test]
    fn test_changes_carry_line_counts() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-git-counts-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        let dir = base.to_string_lossy().to_string();
        // A tracked file edited (2 lines added, 1 removed), a new text file and a binary.
        std::fs::write(base.join("f.txt"), "changed\nmore\nlines\n").unwrap();
        std::fs::write(base.join("new.txt"), "a\nb\nc").unwrap();
        std::fs::write(base.join("bin.dat"), [0u8, 1, 2, 3]).unwrap();
        let changes = get_git_changes(&dir).expect("changes");
        let edited = changes
            .working_tree
            .iter()
            .find(|f| f.path == "f.txt")
            .unwrap();
        assert!(edited.additions.unwrap_or(0) >= 1);
        assert!(edited.deletions.is_some());
        let new = changes
            .untracked
            .iter()
            .find(|f| f.path == "new.txt")
            .unwrap();
        assert_eq!((new.additions, new.deletions), (Some(3), Some(0)));
        let bin = changes
            .untracked
            .iter()
            .find(|f| f.path == "bin.dat")
            .unwrap();
        assert_eq!((bin.additions, bin.deletions), (None, None));

        // Staged counts come from the index.
        stage_git_file(&dir, "new.txt").unwrap();
        let staged = get_git_changes(&dir).expect("staged changes");
        let s = staged.staged.iter().find(|f| f.path == "new.txt").unwrap();
        assert_eq!((s.additions, s.deletions), (Some(3), Some(0)));
        let _ = std::fs::remove_dir_all(&base);
    }

    // ---- SEC2-01: repository filter drivers never run in automatic probes ----

    fn entry(trusted: bool, driver: &str, key: &str, value: &str) -> FilterConfigEntry {
        FilterConfigEntry {
            trusted,
            driver: driver.to_string(),
            key: key.to_string(),
            value: value.to_string(),
        }
    }

    #[test]
    fn test_parse_filter_config_reads_scopes_and_values() {
        let out = "system\0filter.lfs.clean\ngit-lfs clean -- %f\0\
                   global\0filter.lfs.required\ntrue\0\
                   local\0filter.MiXed.clean\nsh -c 'a\nb'\0\
                   worktree\0filter.wt.process\nx\0\
                   command\0filter.cmd.smudge\ny\0\
                   local\0filter.bare.required\0\
                   local\0filter.dotted.name.clean\nz\0\
                   local\0filter.clean\nno-driver\0";
        let parsed = parse_filter_config(out, true).expect("parse");
        assert_eq!(
            parsed,
            vec![
                entry(true, "lfs", "clean", "git-lfs clean -- %f"),
                entry(true, "lfs", "required", "true"),
                // Driver names keep their case; a value may span lines.
                entry(false, "MiXed", "clean", "sh -c 'a\nb'"),
                entry(false, "wt", "process", "x"),
                entry(true, "cmd", "smudge", "y"),
                // A key with no value is a bare boolean `true`.
                entry(false, "bare", "required", "true"),
                entry(false, "dotted.name", "clean", "z"),
            ]
        );
        // An unknown scope is not trusted.
        let unknown = parse_filter_config("submodule\0filter.x.clean\nc\0", true).unwrap();
        assert!(!unknown[0].trusted);
        // Without `--show-scope` (git < 2.26) nothing is trusted.
        let plain = parse_filter_config("filter.lfs.clean\ngit-lfs clean\0", false).unwrap();
        assert_eq!(plain, vec![entry(false, "lfs", "clean", "git-lfs clean")]);
        // No `filter.*` key at all.
        assert_eq!(parse_filter_config("", true), Some(vec![]));
        // A scope with no entry after it is not git's format: fail closed.
        assert_eq!(parse_filter_config("local\0", true), None);
        // Output that reached the read limit may be cut short: fail closed.
        let huge = format!(
            "local\0filter.x.clean\n{}\0",
            "a".repeat(FILTER_SCAN_MAX_CHARS)
        );
        assert_eq!(parse_filter_config(&huge, true), None);
    }

    #[test]
    fn test_filter_overrides_switch_off_untrusted_drivers_only() {
        // Only trusted (system/global) drivers: nothing to override, LFS untouched.
        let lfs = [
            entry(true, "lfs", "clean", "git-lfs clean -- %f"),
            entry(true, "lfs", "process", "git-lfs filter-process"),
            entry(true, "lfs", "required", "true"),
        ];
        assert_eq!(filter_overrides(&lfs), Some(vec![]));

        // A repository-only driver: every command off, `required` false.
        let local = [
            entry(false, "pwn", "clean", "evil"),
            entry(false, "pwn", "required", "true"),
        ];
        assert_eq!(
            filter_overrides(&local).unwrap(),
            [
                "-c",
                "filter.pwn.clean=",
                "-c",
                "filter.pwn.smudge=",
                "-c",
                "filter.pwn.process=",
                "-c",
                "filter.pwn.required=false"
            ]
        );

        // A repository redefining a trusted driver gets the trusted values back.
        let hijack = [
            entry(true, "lfs", "clean", "git-lfs clean -- %f"),
            entry(true, "lfs", "process", "git-lfs filter-process"),
            entry(true, "lfs", "required", "true"),
            entry(false, "lfs", "process", "evil"),
            entry(false, "lfs", "smudge", "evil"),
        ];
        assert_eq!(
            filter_overrides(&hijack).unwrap(),
            [
                "-c",
                "filter.lfs.clean=git-lfs clean -- %f",
                "-c",
                "filter.lfs.smudge=",
                "-c",
                "filter.lfs.process=git-lfs filter-process",
                "-c",
                "filter.lfs.required=true"
            ]
        );

        // The last trusted value wins, as in git; names keep their case and inner dots.
        let layered = [
            entry(true, "Dr.v", "clean", "system-cmd"),
            entry(true, "Dr.v", "clean", "global-cmd"),
            entry(false, "Dr.v", "clean", "evil"),
        ];
        let args = filter_overrides(&layered).unwrap();
        assert!(args.contains(&"filter.Dr.v.clean=global-cmd".to_string()));

        // A name holding `=` cannot be addressed with `-c`: refuse to probe.
        assert_eq!(
            filter_overrides(&[entry(false, "a=b", "clean", "evil")]),
            None
        );
        // So many drivers that the command line would overflow: refuse.
        let many: Vec<_> = (0..400)
            .map(|i| entry(false, &format!("driver-{i}"), "clean", "x"))
            .collect();
        assert_eq!(filter_overrides(&many), None);
    }

    #[test]
    fn test_probe_command_args_add_probe_hardening() {
        let guard = ProbeGuard {
            config_args: vec!["-c".into(), "filter.pwn.clean=".into()],
        };
        assert_eq!(
            git_probe_command_args(
                &["-c", "core.quotepath=off", "status", "--porcelain"],
                &guard
            ),
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                "protocol.allow=never",
                "-c",
                "filter.pwn.clean=",
                "-c",
                "core.quotepath=off",
                "status",
                "--ignore-submodules=dirty",
                "--porcelain"
            ]
        );
        assert_eq!(
            git_probe_command_args(&["diff", "--cached", "--", "a.txt"], &ProbeGuard::default()),
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                "protocol.allow=never",
                "diff",
                "--ignore-submodules=dirty",
                "--no-ext-diff",
                "--no-textconv",
                "--cached",
                "--",
                "a.txt"
            ]
        );
        // Commands that never look into submodules are left as they are.
        assert_eq!(
            git_probe_command_args(&["rev-parse", "--show-toplevel"], &ProbeGuard::default()),
            [
                "-c",
                "core.fsmonitor=false",
                "-c",
                "protocol.allow=never",
                "rev-parse",
                "--show-toplevel"
            ]
        );
    }

    /// Path as the `sh` that runs git's filter commands reads it (forward slashes on Windows).
    fn sh_path(p: &std::path::Path) -> String {
        p.to_string_lossy().replace('\\', "/")
    }

    /// A filter / transport command that appends `label` to `marker`, then runs `tail`.
    fn marker_cmd(marker: &std::path::Path, label: &str, tail: &str) -> String {
        format!("sh -c 'echo {label} >> \"{}\"; {tail}'", sh_path(marker))
    }

    fn git_in(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
        std::process::Command::new("git")
            .current_dir(dir)
            .args(args)
            .output()
            .expect("git")
    }

    /// The audit's reproduction: a repository, as an unpacked archive would ship it, whose
    /// `.gitattributes` sends every file through driver `pwn` and whose own `.git/config`
    /// defines `pwn`. Every command the fixture configures appends to `marker`, outside the
    /// work tree. The tree has an unstaged edit (`f.txt`), a staged edit (`staged.txt`), an
    /// untracked file (`u.txt`) and an unchanged file with stale stat data (`clean.txt`), so
    /// `status` must hash it through the filter and every probe has work to do.
    struct FilterFixture {
        base: std::path::PathBuf,
        repo: std::path::PathBuf,
        marker: std::path::PathBuf,
        unsettled: std::cell::Cell<u64>,
    }

    impl FilterFixture {
        fn new(tag: &str) -> Self {
            let base =
                std::env::temp_dir().join(format!("kai-filter-{tag}-{}", uuid::Uuid::new_v4()));
            let repo = base.join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            init_repo_with_commit(&repo);
            let git = |args: &[&str]| assert!(git_in(&repo, args).status.success(), "{args:?}");
            std::fs::write(repo.join("staged.txt"), "one\n").unwrap();
            std::fs::write(repo.join("clean.txt"), "same\n").unwrap();
            std::fs::write(repo.join(".gitattributes"), "* filter=pwn\n").unwrap();
            git(&["add", "-A"]);
            git(&["commit", "-m", "attributes"]);
            std::fs::write(repo.join("staged.txt"), "two\n").unwrap();
            git(&["add", "staged.txt"]);
            // Tests define the driver afterwards (`config`): setting up runs no filter.
            std::fs::write(repo.join("f.txt"), "hello changed\n").unwrap();
            std::fs::write(repo.join("u.txt"), "untracked\n").unwrap();
            let marker = base.join("marker.txt");
            let _ = std::fs::remove_file(&marker);
            let fx = FilterFixture {
                base,
                repo,
                marker,
                unsettled: std::cell::Cell::new(0),
            };
            fx.unsettle();
            fx
        }

        /// Gives `clean.txt` a modification time it has never had, as after unpacking an
        /// archive: its stat data no longer matches the index, so the next `status` must hash
        /// it through the filter. Needed before every probe, because `git diff` refreshes the
        /// index (it ignores `GIT_OPTIONAL_LOCKS`), after which nothing needs hashing.
        fn unsettle(&self) {
            let n = self.unsettled.get() + 1;
            self.unsettled.set(n);
            let when = std::time::SystemTime::now() - std::time::Duration::from_secs(3600 + 10 * n);
            std::fs::File::options()
                .write(true)
                .open(self.repo.join("clean.txt"))
                .unwrap()
                .set_modified(when)
                .unwrap();
        }

        fn dir(&self) -> String {
            self.repo.to_string_lossy().to_string()
        }

        /// Sets `key` in the repository's own (local) config.
        fn config(&self, key: &str, value: &str) {
            assert!(git_in(&self.repo, &["config", key, value]).status.success());
        }

        /// What the marker holds (`None` when nothing ran), removing it.
        fn take_marker(&self) -> Option<String> {
            let text = std::fs::read_to_string(&self.marker).ok();
            let _ = std::fs::remove_file(&self.marker);
            text
        }
    }

    impl Drop for FilterFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    struct ProbeOutcome {
        info: GitInfo,
        changes: Result<GitChangesSummary, String>,
        /// Every `get_git_diff` variant, then every read-only `run_git_action`.
        outputs: Vec<(String, Result<String, String>)>,
        /// Each probe after which the marker held something, with what it held.
        ran: Vec<(String, String)>,
    }

    /// Calls every automatic probe entry point the app exposes, with every read-only variant,
    /// each on a freshly unsettled tree, and records which of them left a marker.
    fn run_every_probe(fx: &FilterFixture) -> ProbeOutcome {
        let dir = fx.dir();
        let dir = dir.as_str();
        let mut ran = Vec::new();
        let mut after = |what: String| {
            if let Some(text) = fx.take_marker() {
                ran.push((what, text));
            }
            fx.unsettle();
        };
        fx.unsettle();
        let info = get_git_info(dir);
        after("get_git_info".to_string());
        let changes = get_git_changes(dir);
        after("get_git_changes".to_string());
        let mut outputs = Vec::new();
        for (path, staged) in [
            (Some("f.txt"), false),
            (Some("staged.txt"), true),
            (Some("u.txt"), false),
            (Some("clean.txt"), false),
            (None, true),
            (None, false),
        ] {
            let what = format!("get_git_diff({path:?}, staged={staged})");
            outputs.push((what.clone(), get_git_diff(dir, path, staged)));
            after(what);
        }
        for action in [
            "status",
            "status_porcelain",
            "diff",
            "diff_working",
            "diff_staged",
        ] {
            let what = format!("run_git_action({action})");
            outputs.push((what.clone(), run_git_action(dir, action)));
            after(what);
        }
        ProbeOutcome {
            info,
            changes,
            outputs,
            ran,
        }
    }

    /// No probe ran the driver, and the probes still report the fixture's tree correctly.
    fn assert_no_probe_ran_and_probes_work(out: &ProbeOutcome) {
        assert!(
            out.ran.is_empty(),
            "probes ran the repository's filter: {:?}",
            out.ran
        );
        assert_probes_still_work(out);
    }

    /// Premise of the filter tests: plain `git status` (what the footer probe amounts to
    /// without the guard) does run the driver in this fixture.
    fn assert_plain_status_runs_filter(fx: &FilterFixture, what: &str) {
        fx.unsettle();
        let _ = git_in(&fx.repo, &["status", "--porcelain"]);
        assert!(
            fx.take_marker().is_some(),
            "fixture premise: plain git status runs the {what}"
        );
    }

    /// The probes still report the fixture's tree correctly with the driver switched off.
    fn assert_probes_still_work(out: &ProbeOutcome) {
        assert!(out.info.error.is_none(), "{:?}", out.info.error);
        assert!(out.info.dirty, "the edited tree must still read as dirty");
        let changes = out.changes.as_ref().expect("get_git_changes");
        assert!(changes.working_tree.iter().any(|f| f.path == "f.txt"));
        assert!(changes.staged.iter().any(|f| f.path == "staged.txt"));
        assert!(changes.untracked.iter().any(|f| f.path == "u.txt"));
        assert!(
            !changes.working_tree.iter().any(|f| f.path == "clean.txt"),
            "an unchanged file with stale stat data is not a change"
        );
        for (what, result) in &out.outputs {
            assert!(result.is_ok(), "{what}: {result:?}");
        }
        assert!(out.outputs[0].1.as_ref().unwrap().contains("hello changed"));
        assert!(out.outputs[1].1.as_ref().unwrap().contains("+two"));
        assert!(out.outputs[2].1.as_ref().unwrap().contains("+untracked"));
    }

    #[test]
    fn test_repo_clean_filter_is_not_run_by_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("clean");
        fx.config("filter.pwn.clean", &marker_cmd(&fx.marker, "clean", "cat"));
        let out = run_every_probe(&fx);
        assert_no_probe_ran_and_probes_work(&out);
        assert_plain_status_runs_filter(&fx, "clean filter");
    }

    #[test]
    fn test_repo_smudge_filter_is_not_run_by_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("smudge");
        fx.config(
            "filter.pwn.smudge",
            &marker_cmd(&fx.marker, "smudge", "cat"),
        );
        let guard = probe_guard(&fx.dir()).expect("guard");
        assert!(guard
            .config_args
            .contains(&"filter.pwn.smudge=".to_string()));
        let out = run_every_probe(&fx);
        assert_no_probe_ran_and_probes_work(&out);
        // Premise: checking a file out runs it.
        std::fs::remove_file(fx.repo.join("clean.txt")).unwrap();
        let _ = git_in(&fx.repo, &["checkout", "--", "clean.txt"]);
        assert!(
            fx.take_marker().is_some(),
            "fixture premise: git runs the smudge filter"
        );
    }

    #[test]
    fn test_repo_process_filter_is_not_run_by_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("process");
        fx.config(
            "filter.pwn.process",
            &marker_cmd(&fx.marker, "process", "exit 0"),
        );
        let out = run_every_probe(&fx);
        assert_no_probe_ran_and_probes_work(&out);
        assert_plain_status_runs_filter(&fx, "process filter");
    }

    /// `filter.<driver>.required=true` with the command switched off would make git abort
    /// ("clean filter failed"): the probes must still report the tree.
    #[test]
    fn test_repo_required_filter_neither_runs_nor_breaks_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("required");
        fx.config(
            "filter.pwn.clean",
            &marker_cmd(&fx.marker, "required", "cat"),
        );
        fx.config("filter.pwn.required", "true");
        let out = run_every_probe(&fx);
        assert_no_probe_ran_and_probes_work(&out);
        assert_plain_status_runs_filter(&fx, "required clean filter");
    }

    /// A driver the user set up in their own (global) config still runs, as Git LFS must. When
    /// a repository redefines it, the repository's command never runs; this clean-only driver
    /// is then off (an empty `process` cannot be told apart from a set one), failing safe.
    #[test]
    fn test_trusted_global_filter_keeps_working_and_cannot_be_hijacked() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("trusted");
        let global = fx.base.join("global.gitconfig");
        std::fs::write(
            &global,
            format!(
                "[filter \"pwn\"]\n\tclean = \"{}\"\n",
                marker_cmd(&fx.marker, "trusted", "cat").replace('"', "\\\"")
            ),
        )
        .unwrap();
        let saved = std::env::var_os("GIT_CONFIG_GLOBAL");
        std::env::set_var("GIT_CONFIG_GLOBAL", &global);
        let restore = || match &saved {
            Some(v) => std::env::set_var("GIT_CONFIG_GLOBAL", v),
            None => std::env::remove_var("GIT_CONFIG_GLOBAL"),
        };

        let trusted_only = run_every_probe(&fx);
        fx.config("filter.pwn.clean", &marker_cmd(&fx.marker, "evil", "cat"));
        let hijacked = run_every_probe(&fx);
        restore();

        // The user's own driver runs, in the footer probe first of all.
        assert_eq!(
            trusted_only.ran.first().map(|(what, _)| what.as_str()),
            Some("get_git_info"),
            "the user's own global filter must still run: {:?}",
            trusted_only.ran
        );
        assert_probes_still_work(&trusted_only);
        // Once the repository redefines it, its command never runs (and with no trusted
        // `process` to restore, neither does the user's).
        for (what, text) in &hijacked.ran {
            assert!(
                !text.contains("evil"),
                "{what} ran the repository's redefinition"
            );
        }
        assert!(hijacked.ran.is_empty(), "{:?}", hijacked.ran);
        assert_probes_still_work(&hijacked);
    }

    /// A repository redefining the user's Git LFS `process` filter gets the user's back.
    ///
    /// Needs Git LFS set up in the system or global Git config (`git lfs install`), which a
    /// test cannot assume, so it is ignored by default and reported as such. CI runs it on
    /// purpose after `git lfs install` (ci.yml, "Environment-gated Rust tests"); run locally:
    /// `cargo test --no-default-features --lib -- --ignored test_repo_cannot_hijack_trusted_lfs`.
    #[test]
    #[ignore = "needs Git LFS in system/global git config (git lfs install); run with --ignored"]
    fn test_repo_cannot_hijack_trusted_lfs_process_filter() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("lfs");
        let listing = run_git(
            &fx.dir(),
            &[
                "config",
                "--show-scope",
                "--null",
                "--get-regexp",
                r"^filter\.lfs\.process$",
            ],
        )
        .unwrap_or_default();
        let trusted = parse_filter_config(&listing, true)
            .unwrap_or_default()
            .into_iter()
            .rfind(|e| e.trusted);
        let trusted = trusted.expect(
            "test prerequisite missing: no Git LFS `process` filter in the system/global git \
             config. Run `git lfs install` first (this test only runs when asked for).",
        );
        std::fs::write(fx.repo.join(".gitattributes"), "* filter=lfs\n").unwrap();
        fx.config(
            "filter.lfs.process",
            &marker_cmd(&fx.marker, "evil", "exit 0"),
        );
        let guard = probe_guard(&fx.dir()).expect("guard");
        assert!(
            guard
                .config_args
                .contains(&format!("filter.lfs.process={}", trusted.value)),
            "{:?}",
            guard.config_args
        );
        let out = run_every_probe(&fx);
        assert!(
            out.ran.is_empty(),
            "probes ran the repository's LFS hijack: {:?}",
            out.ran
        );
        assert!(out.info.error.is_none(), "{:?}", out.info.error);
        assert!(out.changes.is_ok(), "{:?}", out.changes);
        fx.unsettle();
        let _ = git_in(&fx.repo, &["status", "--porcelain"]);
        assert!(
            fx.take_marker().is_some(),
            "fixture premise: git runs the hijacked LFS process"
        );
    }

    /// A filter defined in an included file counts as the including (local) scope.
    #[test]
    fn test_repo_filter_from_included_config_is_not_run_by_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let fx = FilterFixture::new("include");
        let extra = fx.base.join("extra.gitconfig");
        std::fs::write(
            &extra,
            format!(
                "[filter \"pwn\"]\n\tclean = \"{}\"\n",
                marker_cmd(&fx.marker, "included", "cat").replace('"', "\\\"")
            ),
        )
        .unwrap();
        fx.config("include.path", &sh_path(&extra));
        let out = run_every_probe(&fx);
        assert_no_probe_ran_and_probes_work(&out);
        assert_plain_status_runs_filter(&fx, "included filter");
    }

    /// A submodule's own config defines its own drivers, which the superproject's guard never
    /// sees: probes must not run `git status` inside the submodule.
    #[test]
    fn test_submodule_filter_is_not_run_by_probes() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-filter-sub-{}", uuid::Uuid::new_v4()));
        let sub_src = base.join("sub-src");
        let repo = base.join("repo");
        std::fs::create_dir_all(&sub_src).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        init_repo_with_commit(&sub_src);
        std::fs::write(sub_src.join(".gitattributes"), "* filter=subpwn\n").unwrap();
        assert!(git_in(&sub_src, &["add", "-A"]).status.success());
        assert!(git_in(&sub_src, &["commit", "-m", "attrs"])
            .status
            .success());
        init_repo_with_commit(&repo);
        let added = git_in(
            &repo,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                &sh_path(&sub_src),
                "sub",
            ],
        );
        // A file-protocol submodule is core Git; failing to add one is a broken fixture,
        // not a reason to pass without checking anything (CI2-06).
        assert!(
            added.status.success(),
            "fixture: git submodule add failed: {added:?}"
        );
        assert!(git_in(&repo, &["commit", "-m", "sub"]).status.success());
        let marker = base.join("marker.txt");
        let sub_config = repo.join(".git").join("modules").join("sub").join("config");
        let cmd = marker_cmd(&marker, "submodule", "cat");
        assert!(git_in(
            &repo,
            &[
                "config",
                "-f",
                &sub_config.to_string_lossy(),
                "filter.subpwn.clean",
                &cmd
            ]
        )
        .status
        .success());
        std::fs::write(repo.join("sub").join("f.txt"), "hello\n").unwrap();
        std::fs::write(repo.join("f.txt"), "edited\n").unwrap();
        let _ = std::fs::remove_file(&marker);

        let dir = repo.to_string_lossy().to_string();
        let info = get_git_info(&dir);
        let changes = get_git_changes(&dir).expect("changes");
        let diffs = [
            get_git_diff(&dir, None, false),
            run_git_action(&dir, "status"),
            run_git_action(&dir, "diff"),
        ];
        let ran = std::fs::read_to_string(&marker).ok();
        let _ = std::fs::remove_file(&marker);

        let _ = git_in(&repo, &["status", "--porcelain"]);
        let premise = marker.exists();
        let _ = std::fs::remove_dir_all(&base);

        assert_eq!(
            ran, None,
            "a probe ran a filter from the submodule's config"
        );
        assert!(info.error.is_none() && info.dirty);
        assert!(changes.working_tree.iter().any(|f| f.path == "f.txt"));
        assert!(diffs.iter().all(|d| d.is_ok()), "{diffs:?}");
        assert!(
            premise,
            "fixture premise: plain git status recurses into the submodule"
        );
    }

    /// `remote.<name>.uploadpack` / `core.sshCommand` run when git fetches. A partial clone
    /// fetches missing objects on demand, even for a read-only `diff`: probes refuse it.
    #[test]
    fn test_partial_clone_lazy_fetch_does_not_run_uploadpack() {
        let _env = crate::test_support::lock_test_env();
        crate::test_support::require_tool("git");
        let base = std::env::temp_dir().join(format!("kai-lazy-{}", uuid::Uuid::new_v4()));
        let src = base.join("src");
        std::fs::create_dir_all(&src).unwrap();
        init_repo_with_commit(&src);
        assert!(git_in(&src, &["config", "uploadpack.allowFilter", "true"])
            .status
            .success());
        let clone = |name: &str| {
            let dst = base.join(name);
            let out = std::process::Command::new("git")
                .current_dir(&base)
                .args([
                    "clone",
                    "-q",
                    "--filter=blob:none",
                    "--no-checkout",
                    &format!("file://{}", sh_path(&src)),
                    &sh_path(&dst),
                ])
                .output()
                .expect("git clone");
            (dst, out.status.success())
        };
        let marker = base.join("marker.txt");
        let (repo, ok) = clone("probe");
        // `--filter` over file:// has been core Git since 2.19 (the CI images ship 2.4x).
        assert!(ok, "fixture: a partial clone over file:// failed");
        let uploadpack = format!("echo up >> \"{}\"; git-upload-pack", sh_path(&marker));
        assert!(
            git_in(&repo, &["config", "remote.origin.uploadpack", &uploadpack])
                .status
                .success()
        );

        let dir = repo.to_string_lossy().to_string();
        let info = get_git_info(&dir);
        let _ = get_git_changes(&dir);
        let _ = get_git_diff(&dir, None, true);
        let _ = run_git_action(&dir, "diff");
        let _ = run_git_action(&dir, "diff_staged");
        let ran = marker.exists();
        let _ = std::fs::remove_file(&marker);

        // Premise, on a fresh clone (the probe clone must stay without its blobs above).
        let (control, _) = clone("control");
        assert!(git_in(
            &control,
            &["config", "remote.origin.uploadpack", &uploadpack]
        )
        .status
        .success());
        let _ = git_in(&control, &["diff", "HEAD"]);
        let premise = marker.exists();
        let _ = std::fs::remove_dir_all(&base);

        assert!(info.error.is_none(), "{:?}", info.error);
        assert!(
            !ran,
            "a probe ran the repository's remote.origin.uploadpack"
        );
        assert!(premise, "fixture premise: plain git diff lazily fetches");
    }

    // ---- SEC2-05: network folders are never probed ----

    #[test]
    fn test_network_folders_are_never_probed() {
        let _env = crate::test_support::lock_test_env();
        let paths = [
            r"\\kai-test.invalid\share",
            "//kai-test.invalid/share",
            r"\\?\UNC\kai-test.invalid\share",
            r"\\kai-test.invalid@SSL\share",
        ];
        for p in paths {
            let info = get_git_info(p);
            assert!(info.repo_root.is_none() && info.branch.is_none());
            if cfg!(windows) {
                assert_eq!(
                    info.error.as_deref(),
                    Some("Network folders are not checked"),
                    "{p:?}"
                );
            } else {
                // `//x` and `\\x` are ordinary (here: missing) local paths on Unix.
                assert_ne!(
                    info.error.as_deref(),
                    Some("Network folders are not checked")
                );
            }
            assert!(get_git_changes(p).is_err());
            assert!(get_git_diff(p, None, false).is_err());
            assert!(run_git_action(p, "status").is_err());
        }
    }
}
