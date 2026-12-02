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
/// - missing path → "Directory does not exist"
/// - permission-denied / inaccessible → "Directory is not accessible"
/// - existing non-directory → "Not a directory"
/// - git binary absent from PATH → "Git is not installed or not on PATH"
/// - otherwise not a repo / git failure → "Not a git repository or git is missing"
pub fn get_git_info(cwd: &str) -> GitInfo {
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
    let status = run_git(
        trimmed,
        &["-c", "core.quotepath=off", "status", "--porcelain"],
    );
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
    let info = get_git_info(cwd);
    if info.repo_root.is_none() {
        return Err("Not a valid git repository".to_string());
    }
    let repo_dir = info.repo_root.unwrap();
    // Status commands add -c core.quotepath=off so filenames with spaces
    // or non-ASCII bytes are not C-string quoted in the output.
    let result = match action {
        "fetch" => run_git_bounded(&repo_dir, &["fetch", "--all", "--prune"], 1_000_000, false),
        "pull" => run_git_bounded(&repo_dir, &["pull", "--ff-only"], 1_000_000, false),
        "status" => run_git_bounded(
            &repo_dir,
            &["-c", "core.quotepath=off", "status", "--short"],
            1_000_000,
            false,
        ),
        "status_porcelain" => run_git_bounded(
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
        ),
        "diff" => run_git_bounded(&repo_dir, &["diff", "HEAD"], 1_000_000, true),
        "diff_working" => run_git_bounded(&repo_dir, &["diff"], 1_000_000, true),
        "diff_staged" => run_git_bounded(&repo_dir, &["diff", "--cached"], 1_000_000, true),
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
    let info = get_git_info(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;

    if let Some(path) = rel_path {
        let valid_path = validate_repo_rel_path(&repo_dir, path)?;
        if staged {
            let res = run_git_bounded(
                &repo_dir,
                &["diff", "--cached", "--", valid_path],
                1_000_000,
                true,
            );
            return Ok(res.unwrap_or_default());
        }
        // Try normal unstaged diff
        let res = run_git_bounded(&repo_dir, &["diff", "--", valid_path], 1_000_000, true);
        if let Some(d) = res {
            if !d.is_empty() {
                return Ok(d);
            }
        }
        // If empty, check if untracked by diffing with /dev/null
        let full_path = Path::new(&repo_dir).join(valid_path);
        if full_path.is_file() {
            let no_index_res = run_git_bounded(
                &repo_dir,
                &["diff", "--no-index", "--", "/dev/null", valid_path],
                1_000_000,
                true,
            );
            if let Some(d) = no_index_res {
                if !d.is_empty() {
                    return Ok(d);
                }
            }
        }
        // Fallback to diff HEAD
        let head_res = run_git_bounded(
            &repo_dir,
            &["diff", "HEAD", "--", valid_path],
            1_000_000,
            true,
        );
        Ok(head_res.unwrap_or_default())
    } else if staged {
        let res = run_git_bounded(&repo_dir, &["diff", "--cached"], 1_000_000, true);
        Ok(res.unwrap_or_default())
    } else {
        let res = run_git_bounded(&repo_dir, &["diff"], 1_000_000, true);
        Ok(res.unwrap_or_default())
    }
}

/// Retrieves structured changes list (working tree, staged, untracked).
pub fn get_git_changes(cwd: &str) -> Result<GitChangesSummary, String> {
    let info = get_git_info(cwd);
    let repo_dir = info.repo_root.ok_or("Not a valid git repository")?;
    let status_out = run_git_bounded(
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
        run_git_bounded(&repo_dir, &args, 1_000_000, true)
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

fn run_git(cwd: &str, args: &[&str]) -> Option<String> {
    run_git_bounded(cwd, args, 512, false)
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

/// Builds the full argument list for one git invocation: the hardening options,
/// then the caller's arguments; `diff` additionally gets `--no-ext-diff
/// --no-textconv` so a repository's `diff.external` / `diff.<driver>.textconv`
/// programs never run either.
///
/// Residual risk (documented in SECURITY.md): clean/smudge filter drivers
/// (`filter.<name>.clean`) defined in a repository's own config and referenced
/// from its `.gitattributes` can still run during `status`/`diff`.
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
    let mut c = Command::new("git");
    // Directories added after startup (Unix) must reach the lookup of `git` itself too.
    if let Some(path) = crate::kai_cli::spawn_path_with_extras() {
        c.env("PATH", path);
    }
    c.current_dir(cwd)
        .args(git_command_args(args))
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

    fn git_available() -> bool {
        std::process::Command::new("git")
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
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
        if !git_available() {
            return;
        }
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
        if !git_available() {
            return;
        }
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
        if !git_available() {
            return;
        }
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
        if !git_available() {
            return;
        }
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
        if !git_available() {
            return;
        }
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
        if !git_available() {
            return;
        }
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
        if !git_available() {
            return;
        }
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

    #[test]
    fn test_large_repo_changes_stay_bounded() {
        let _env = crate::test_support::lock_test_env();
        if !git_available() {
            return;
        }
        let base = std::env::temp_dir().join(format!("kai-git-large-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        init_repo_with_commit(&base);
        for i in 0..200 {
            let _ = std::fs::write(base.join(format!("bulk-{}.txt", i)), "bulk\n");
        }
        let dir = base.to_string_lossy().to_string();
        let start = std::time::Instant::now();
        let info = get_git_info(&dir);
        assert!(info.dirty);
        let changes = get_git_changes(&dir).expect("large changes");
        assert_eq!(changes.untracked.len(), 200);
        assert!(start.elapsed() < std::time::Duration::from_secs(8));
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
        if !git_available() {
            return;
        }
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
}
