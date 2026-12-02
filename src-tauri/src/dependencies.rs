//! First-run dependency check: what a clean machine still needs for Kai's
//! optional features, and the exact command that installs each missing piece
//! with the package manager this machine has.
//!
//! The installers already ship everything the app itself needs (the WebView,
//! the GTK libraries a `.deb` depends on, and a private Node.js for the `kai`
//! CLI). What they do not and should not ship are the user's own tools:
//!
//! * **Git**: every Git feature (branch in the footer, Review Changes) runs `git`.
//! * **Node.js and npm**: the AI coding CLIs (Claude Code, Codex, Gemini, …) are
//!   npm packages. The bundled Node.js has no npm and is private to Kai, so it
//!   never counts here.
//! * **The AI CLIs themselves**, installed with npm.
//!
//! Nothing is installed from here. The report only says what is missing and
//! which command would install it; the UI types that command into a visible
//! terminal tab, so the user sees it, answers `sudo`/UAC prompts and package
//! manager questions, and can stop it. Detection runs no installer and never
//! touches the network.
//!
//! Every OS is covered: Windows (winget, then Scoop, then Chocolatey), macOS
//! (Homebrew, or Apple's Command Line Tools for Git), Linux (apt, dnf, yum,
//! pacman, zypper, apk). Inside a Flatpak the checks run on the host through
//! `flatpak-spawn --host`, where the terminal's shells (and so the install
//! commands) run too.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Oldest Node.js the AI CLIs support (Claude Code, Codex and Gemini CLI all need 18+).
pub const MIN_NODE_MAJOR: u32 = 18;

/// Longest a `--version` probe may run before it is killed and ignored.
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Platform {
    Windows,
    Macos,
    Linux,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(target_os = "windows") {
            Platform::Windows
        } else if cfg!(target_os = "macos") {
            Platform::Macos
        } else {
            Platform::Linux
        }
    }
}

/// A package manager Kai knows how to drive, in the order each OS prefers them.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageManager {
    Winget,
    Scoop,
    Chocolatey,
    Homebrew,
    Apt,
    Dnf,
    Yum,
    Pacman,
    Zypper,
    Apk,
}

impl PackageManager {
    fn program(self) -> &'static str {
        match self {
            PackageManager::Winget => "winget",
            PackageManager::Scoop => "scoop",
            PackageManager::Chocolatey => "choco",
            PackageManager::Homebrew => "brew",
            PackageManager::Apt => "apt-get",
            PackageManager::Dnf => "dnf",
            PackageManager::Yum => "yum",
            PackageManager::Pacman => "pacman",
            PackageManager::Zypper => "zypper",
            PackageManager::Apk => "apk",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            PackageManager::Winget => "winget",
            PackageManager::Scoop => "Scoop",
            PackageManager::Chocolatey => "Chocolatey",
            PackageManager::Homebrew => "Homebrew",
            PackageManager::Apt => "apt",
            PackageManager::Dnf => "dnf",
            PackageManager::Yum => "yum",
            PackageManager::Pacman => "pacman",
            PackageManager::Zypper => "zypper",
            PackageManager::Apk => "apk",
        }
    }

    fn candidates(platform: Platform) -> &'static [PackageManager] {
        match platform {
            Platform::Windows => &[
                PackageManager::Winget,
                PackageManager::Scoop,
                PackageManager::Chocolatey,
            ],
            Platform::Macos => &[PackageManager::Homebrew],
            // dnf before yum: newer Fedora/RHEL keep `yum` as an alias of dnf.
            Platform::Linux => &[
                PackageManager::Apt,
                PackageManager::Dnf,
                PackageManager::Yum,
                PackageManager::Pacman,
                PackageManager::Zypper,
                PackageManager::Apk,
                // Linuxbrew, for distros without one of the above.
                PackageManager::Homebrew,
            ],
        }
    }
}

/// The package manager found on this machine and how to call it in a command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundManager {
    pub manager: PackageManager,
    /// `brew` when it is on `PATH`, else its absolute path (a fresh Homebrew is
    /// not on `PATH` until the user runs the `shellenv` lines it prints).
    pub invocation: String,
}

/// How to install one missing dependency.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct InstallPlan {
    /// One shell command line. Valid in PowerShell and cmd on Windows, and in
    /// sh/bash/zsh/fish elsewhere.
    pub command: String,
    /// What runs it (`winget`, `Homebrew`, `npm`, …), for the button label.
    pub via: String,
    /// The command asks for an administrator password or elevation.
    pub needs_admin: bool,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DependencyKind {
    Tool,
    AiCli,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DependencyStatus {
    pub id: String,
    pub name: String,
    /// What in Kai needs it, in a few words.
    pub purpose: String,
    pub kind: DependencyKind,
    /// Installed and usable.
    pub available: bool,
    pub version: Option<String>,
    pub path: Option<String>,
    /// Why it is not usable when that is more than "not installed".
    pub problem: Option<String>,
    /// `None` when no package manager can install it here: use `manual_url`.
    pub install: Option<InstallPlan>,
    pub manual_url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DependencyReport {
    pub platform: Platform,
    /// Label of the package manager used for the install commands.
    pub package_manager: Option<String>,
    /// The checks ran on the host of a Flatpak sandbox.
    pub flatpak: bool,
    pub items: Vec<DependencyStatus>,
    /// One command for every core tool (Git, Node.js and npm) that is missing and
    /// installable here; installed tools are left out. `None` when nothing is.
    pub install_missing: Option<MissingInstall>,
    pub notes: Vec<String>,
}

/// [`DependencyReport::install_missing`]: the ids it covers and the combined command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MissingInstall {
    pub ids: Vec<String>,
    #[serde(flatten)]
    pub plan: InstallPlan,
}

/// What the report needs to know about the machine. The real one looks at this
/// computer (or the Flatpak host); tests use a fake.
pub trait Probe {
    /// Absolute path of a runnable `name` on PATH or in a well-known install folder.
    fn which(&self, name: &str) -> Option<String>;
    /// First line of stdout of a program that exited successfully within the time limit.
    fn output(&self, program: &str, args: &[&str]) -> Option<String>;
    fn exists(&self, path: &str) -> bool;
    /// The current user may create files in `dir`.
    fn writable(&self, dir: &str) -> bool;
    /// The user's home folder.
    fn home(&self) -> Option<String>;
}

// ---- The report ------------------------------------------------------------------------

/// The package manager install commands use, first match in the OS's order.
pub fn find_package_manager(platform: Platform, probe: &dyn Probe) -> Option<FoundManager> {
    for &manager in PackageManager::candidates(platform) {
        if let Some(path) = probe.which(manager.program()) {
            // On PATH for the shell when PATH lookup finds it; `which` also searches
            // well-known folders, so check how it was found.
            let invocation = if manager == PackageManager::Homebrew && is_homebrew_fallback(&path) {
                path
            } else {
                manager.program().to_string()
            };
            return Some(FoundManager {
                manager,
                invocation,
            });
        }
        if manager == PackageManager::Homebrew {
            for abs in HOMEBREW_LOCATIONS {
                if probe.exists(abs) {
                    return Some(FoundManager {
                        manager,
                        invocation: abs.to_string(),
                    });
                }
            }
        }
    }
    None
}

const HOMEBREW_LOCATIONS: [&str; 3] = [
    "/opt/homebrew/bin/brew",
    "/usr/local/bin/brew",
    "/home/linuxbrew/.linuxbrew/bin/brew",
];

/// A `brew` found in a fixed Homebrew folder that is not on the shell's PATH must be
/// called by its full path; `/usr/local/bin` is on every default PATH.
fn is_homebrew_fallback(path: &str) -> bool {
    path != "/usr/local/bin/brew"
        && HOMEBREW_LOCATIONS.contains(&path)
        && !std::env::var("PATH")
            .unwrap_or_default()
            .split(':')
            .any(|d| Path::new(d).join("brew") == Path::new(path))
}

pub fn build_report(platform: Platform, probe: &dyn Probe, flatpak: bool) -> DependencyReport {
    let pm = find_package_manager(platform, probe);
    let git = git_status(platform, probe, pm.as_ref());
    let node = node_status(platform, probe, pm.as_ref());
    let node_ready = node.available && node.problem.is_none();
    let npm_needs_sudo = node_ready && platform != Platform::Windows && !npm_global_writable(probe);
    let install_missing = missing_install(
        platform,
        pm.as_ref(),
        &[(CoreTool::Git, &git), (CoreTool::Node, &node)],
    );

    let mut items = vec![git, node];
    for cli in AI_CLIS {
        items.push(ai_cli_status(
            platform,
            probe,
            cli,
            node_ready,
            npm_needs_sudo,
        ));
    }

    let mut notes = Vec::new();
    match (&pm, platform) {
        (None, Platform::Windows) => notes.push(
            "No package manager found. Install \"App Installer\" from the Microsoft Store to get winget, or use the download links."
                .to_string(),
        ),
        (None, Platform::Macos) => notes.push(
            "Homebrew is not installed. Get it from https://brew.sh to install Node.js from here, or use the download links."
                .to_string(),
        ),
        (None, Platform::Linux) => notes.push(
            "No supported package manager found (apt, dnf, yum, pacman, zypper, apk). Use the download links."
                .to_string(),
        ),
        _ => {}
    }
    notes.push(
        "Installs run in a new terminal tab. When one finishes, press Re-check. Open a new tab to use what you installed."
            .to_string(),
    );

    DependencyReport {
        platform,
        package_manager: pm.map(|p| p.manager.label().to_string()),
        flatpak,
        items,
        install_missing,
        notes,
    }
}

/// The combined install for the core tools that offer one (an installed tool offers
/// none, so it is skipped), with their notes.
fn missing_install(
    platform: Platform,
    pm: Option<&FoundManager>,
    core: &[(CoreTool, &DependencyStatus)],
) -> Option<MissingInstall> {
    let missing: Vec<_> = core.iter().filter(|(_, s)| s.install.is_some()).collect();
    let tools: Vec<CoreTool> = missing.iter().map(|(t, _)| *t).collect();
    let mut plan = tools_install(platform, pm, &tools)?;
    // Without a package manager on macOS only Git is installable: list what it covers.
    let ids: Vec<String> = tools
        .iter()
        .filter(|t| pm.is_some() || **t == CoreTool::Git)
        .map(|t| t.id().to_string())
        .collect();
    let mut notes: Vec<&str> = Vec::new();
    for (_, s) in &missing {
        if let Some(n) = s.install.as_ref().and_then(|p| p.note.as_deref()) {
            if !notes.contains(&n) {
                notes.push(n);
            }
        }
    }
    plan.note = (!notes.is_empty()).then(|| notes.join(" "));
    Some(MissingInstall { ids, plan })
}

fn git_status(
    platform: Platform,
    probe: &dyn Probe,
    pm: Option<&FoundManager>,
) -> DependencyStatus {
    let mut path = probe.which("git");
    let mut problem = None;
    // macOS ships /usr/bin/git as a stub that only works once Apple's Command Line
    // Tools are installed (running it then opens Apple's install dialog instead).
    if platform == Platform::Macos
        && path.as_deref() == Some("/usr/bin/git")
        && probe.output("xcode-select", &["-p"]).is_none()
    {
        path = None;
        problem = Some(
            "macOS's built-in git needs Apple's Command Line Tools, which are not installed."
                .to_string(),
        );
    }
    let version = path
        .as_deref()
        .and_then(|p| probe.output(p, &["--version"]))
        .and_then(|out| parse_git_version(&out));
    let available = path.is_some();
    DependencyStatus {
        id: "git".to_string(),
        name: "Git".to_string(),
        purpose: "Branch status, Review Changes and other Git features".to_string(),
        kind: DependencyKind::Tool,
        available,
        version,
        path,
        problem,
        install: if available {
            None
        } else {
            git_install(platform, pm)
        },
        manual_url: match platform {
            Platform::Windows => "https://git-scm.com/download/win",
            Platform::Macos => "https://git-scm.com/download/mac",
            Platform::Linux => "https://git-scm.com/download/linux",
        }
        .to_string(),
    }
}

fn node_status(
    platform: Platform,
    probe: &dyn Probe,
    pm: Option<&FoundManager>,
) -> DependencyStatus {
    let node = probe.which("node");
    let npm = probe.which("npm");
    let version = node
        .as_deref()
        .and_then(|p| probe.output(p, &["--version"]))
        .and_then(|out| parse_node_version(&out));
    let mut problem = None;
    if node.is_some() && npm.is_none() {
        problem = Some("Node.js is installed but npm is missing.".to_string());
    } else if let Some(major) = version.as_deref().and_then(node_major) {
        if major < MIN_NODE_MAJOR {
            problem = Some(format!(
                "Node.js {} is too old: the AI CLIs need {MIN_NODE_MAJOR} or newer.",
                version.as_deref().unwrap_or_default()
            ));
        }
    }
    let available = node.is_some() && npm.is_some();
    let mut install = if available && problem.is_none() {
        None
    } else {
        node_install(platform, pm)
    };
    // A distribution's own Node.js can be older than the AI CLIs need.
    if let Some(plan) = install.as_mut() {
        if problem.as_deref().is_some_and(|p| p.contains("too old"))
            && matches!(
                pm.map(|p| p.manager),
                Some(PackageManager::Apt | PackageManager::Dnf | PackageManager::Yum)
            )
        {
            plan.note = Some(format!(
                "Your distribution's Node.js may still be older than {MIN_NODE_MAJOR}. If it is, install the LTS from nodejs.org."
            ));
        }
    }
    DependencyStatus {
        id: "node".to_string(),
        name: "Node.js and npm".to_string(),
        purpose: "Needed to install and run the AI coding CLIs".to_string(),
        kind: DependencyKind::Tool,
        available,
        version,
        path: node,
        problem,
        install,
        manual_url: "https://nodejs.org/en/download".to_string(),
    }
}

struct AiCli {
    id: &'static str,
    name: &'static str,
    package: &'static str,
    binaries: &'static [&'static str],
    docs: &'static str,
}

/// The npm-installed AI CLIs Kai works with (ids match `ai_cli.rs`).
const AI_CLIS: &[AiCli] = &[
    AiCli {
        id: "claude",
        name: "Claude Code",
        package: "@anthropic-ai/claude-code",
        binaries: &["claude"],
        docs: "https://docs.anthropic.com/en/docs/claude-code",
    },
    AiCli {
        id: "codex",
        name: "Codex CLI",
        package: "@openai/codex",
        binaries: &["codex"],
        docs: "https://github.com/openai/codex",
    },
    AiCli {
        id: "gemini",
        name: "Gemini CLI",
        package: "@google/gemini-cli",
        binaries: &["gemini", "gemini-cli"],
        docs: "https://github.com/google-gemini/gemini-cli",
    },
    AiCli {
        id: "opencode",
        name: "opencode",
        package: "opencode-ai",
        binaries: &["opencode"],
        docs: "https://opencode.ai/docs",
    },
    AiCli {
        id: "copilot",
        name: "GitHub Copilot CLI",
        package: "@github/copilot",
        binaries: &["copilot"],
        docs: "https://docs.github.com/en/copilot",
    },
];

fn ai_cli_status(
    platform: Platform,
    probe: &dyn Probe,
    cli: &AiCli,
    node_ready: bool,
    npm_needs_sudo: bool,
) -> DependencyStatus {
    let path = cli.binaries.iter().find_map(|b| probe.which(b));
    let available = path.is_some();
    let (install, problem) = if available {
        (None, None)
    } else if node_ready {
        (
            Some(npm_install(platform, cli.package, npm_needs_sudo)),
            None,
        )
    } else {
        (None, Some("Install Node.js and npm first.".to_string()))
    };
    DependencyStatus {
        id: cli.id.to_string(),
        name: cli.name.to_string(),
        purpose: "Optional AI coding assistant".to_string(),
        kind: DependencyKind::AiCli,
        available,
        version: None,
        path,
        problem,
        install,
        manual_url: cli.docs.to_string(),
    }
}

/// Every download/docs page the dependency setup links to. The link button opens
/// these through the allow-listed URL opener, so the list is exact, not a pattern.
const DOWNLOAD_PAGES: &[&str] = &[
    "https://git-scm.com/download/win",
    "https://git-scm.com/download/mac",
    "https://git-scm.com/download/linux",
    "https://nodejs.org/en/download",
    "https://brew.sh",
];

/// `url` is one of the pages [`build_report`] links to.
pub fn is_download_page(url: &str) -> bool {
    DOWNLOAD_PAGES.contains(&url) || AI_CLIS.iter().any(|c| c.docs == url)
}

// ---- Install commands ------------------------------------------------------------------

fn plan(
    command: impl Into<String>,
    via: &str,
    needs_admin: bool,
    note: Option<&str>,
) -> InstallPlan {
    InstallPlan {
        command: command.into(),
        via: via.to_string(),
        needs_admin,
        note: note.map(str::to_string),
    }
}

const WINGET_FLAGS: &str =
    "-e --source winget --accept-package-agreements --accept-source-agreements";
const CHOCO_NOTE: &str = "Chocolatey needs an administrator terminal: run Kai as administrator, or use the download link.";
const SUDO_NOTE: &str = "Asks for your password (sudo).";

/// A core tool the setup can install with the OS package manager.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoreTool {
    Git,
    Node,
}

impl CoreTool {
    fn id(self) -> &'static str {
        match self {
            CoreTool::Git => "git",
            CoreTool::Node => "node",
        }
    }

    /// The package names `manager` installs this tool from.
    fn packages(self, manager: PackageManager) -> &'static [&'static str] {
        use PackageManager::*;
        match (self, manager) {
            (CoreTool::Git, Winget) => &["Git.Git"],
            (CoreTool::Git, _) => &["git"],
            (CoreTool::Node, Winget) => &["OpenJS.NodeJS.LTS"],
            (CoreTool::Node, Scoop | Chocolatey) => &["nodejs-lts"],
            (CoreTool::Node, Homebrew) => &["node"],
            // openSUSE names the current default Node.js this way.
            (CoreTool::Node, Zypper) => &["nodejs-default", "npm-default"],
            // Debian/Ubuntu (and most others) package npm separately.
            (CoreTool::Node, Apt | Dnf | Yum | Pacman | Apk) => &["nodejs", "npm"],
        }
    }
}

pub fn git_install(platform: Platform, pm: Option<&FoundManager>) -> Option<InstallPlan> {
    tools_install(platform, pm, &[CoreTool::Git])
}

pub fn node_install(platform: Platform, pm: Option<&FoundManager>) -> Option<InstallPlan> {
    tools_install(platform, pm, &[CoreTool::Node])
}

/// One command that installs every tool in `tools` with this machine's package
/// manager: a single package-manager call where it takes several packages (one
/// `sudo` prompt on Linux), and each winget install in turn on Windows, where one
/// failing does not stop the next. `None` when nothing in `tools` can be installed here.
pub fn tools_install(
    platform: Platform,
    pm: Option<&FoundManager>,
    tools: &[CoreTool],
) -> Option<InstallPlan> {
    let Some(pm) = pm else {
        // Apple's Command Line Tools include git and need no package manager.
        return (platform == Platform::Macos && tools.contains(&CoreTool::Git)).then(|| {
            plan(
                "xcode-select --install",
                "Apple Command Line Tools",
                false,
                Some("Opens Apple's installer; follow its window, then press Re-check."),
            )
        });
    };
    let pkgs: Vec<&str> = tools
        .iter()
        .flat_map(|t| t.packages(pm.manager).iter().copied())
        .collect();
    if pkgs.is_empty() {
        return None;
    }
    let list = pkgs.join(" ");
    let b = &pm.invocation;
    Some(match pm.manager {
        PackageManager::Winget => {
            let each: Vec<String> = pkgs
                .iter()
                .map(|id| format!("winget install --id {id} {WINGET_FLAGS}"))
                .collect();
            // `cmd /c "a & b"` runs both in PowerShell and in cmd alike (PowerShell 5.1
            // has no `&&`, cmd has no `;`), and the second runs even if the first fails.
            let command = if each.len() == 1 {
                each[0].clone()
            } else {
                format!("cmd /c \"{}\"", each.join(" & "))
            };
            plan(
                command,
                "winget",
                false,
                Some("Windows may ask for permission to install."),
            )
        }
        PackageManager::Scoop => plan(format!("scoop install {list}"), "Scoop", false, None),
        PackageManager::Chocolatey => plan(
            format!("choco install {list} -y"),
            "Chocolatey",
            true,
            Some(CHOCO_NOTE),
        ),
        PackageManager::Homebrew => plan(format!("{b} install {list}"), "Homebrew", false, None),
        PackageManager::Apt => plan(
            format!("sudo apt-get update && sudo apt-get install -y {list}"),
            "apt",
            true,
            Some(SUDO_NOTE),
        ),
        PackageManager::Dnf => plan(
            format!("sudo dnf install -y {list}"),
            "dnf",
            true,
            Some(SUDO_NOTE),
        ),
        PackageManager::Yum => plan(
            format!("sudo yum install -y {list}"),
            "yum",
            true,
            Some(SUDO_NOTE),
        ),
        PackageManager::Pacman => plan(
            format!("sudo pacman -S --needed --noconfirm {list}"),
            "pacman",
            true,
            Some(SUDO_NOTE),
        ),
        PackageManager::Zypper => plan(
            format!("sudo zypper --non-interactive install {list}"),
            "zypper",
            true,
            Some(SUDO_NOTE),
        ),
        PackageManager::Apk => plan(format!("sudo apk add {list}"), "apk", true, Some(SUDO_NOTE)),
    })
}

/// `npm install -g <package>`. On Windows `npm.cmd`, not `npm`: PowerShell resolves
/// `npm` to `npm.ps1`, which a fresh Windows refuses to run (execution policy
/// "Restricted"). Elsewhere `sudo` when the global folder belongs to root (a
/// distribution's Node.js), never for Homebrew, nvm, Volta or a user prefix.
pub fn npm_install(platform: Platform, package: &str, needs_sudo: bool) -> InstallPlan {
    match platform {
        Platform::Windows => plan(format!("npm.cmd install -g {package}"), "npm", false, None),
        _ if needs_sudo => plan(
            format!("sudo npm install -g {package}"),
            "npm",
            true,
            Some(SUDO_NOTE),
        ),
        _ => plan(format!("npm install -g {package}"), "npm", false, None),
    }
}

/// Whether `npm install -g` can write without `sudo`: a `prefix=` in `~/.npmrc` is the
/// user's own folder; otherwise the global `lib` folder next to npm's `bin` folder.
fn npm_global_writable(probe: &dyn Probe) -> bool {
    if let Some(home) = probe.home() {
        let npmrc = Path::new(&home).join(".npmrc");
        if let Ok(text) = std::fs::read_to_string(npmrc) {
            if npmrc_sets_prefix(&text) {
                return true;
            }
        }
    }
    let Some(npm) = probe.which("npm") else {
        return true;
    };
    // Only asked on macOS/Linux (or a Flatpak host), so the paths are `/`-separated
    // whatever OS this is compiled for: `<prefix>/bin/npm` → `<prefix>/lib/...`.
    let Some(prefix) = npm.rsplitn(3, '/').nth(2).filter(|p| !p.is_empty()) else {
        return true;
    };
    let modules = format!("{prefix}/lib/node_modules");
    let target = if probe.exists(&modules) {
        modules
    } else {
        format!("{prefix}/lib")
    };
    probe.writable(&target)
}

fn npmrc_sets_prefix(text: &str) -> bool {
    text.lines().any(|l| {
        let l = l.trim();
        !l.starts_with(['#', ';'])
            && l.split_once('=')
                .is_some_and(|(k, v)| k.trim() == "prefix" && !v.trim().is_empty())
    })
}

// ---- Parsing ---------------------------------------------------------------------------

/// `git version 2.47.1.windows.1` → `2.47.1.windows.1`.
pub fn parse_git_version(out: &str) -> Option<String> {
    let v = out.trim().strip_prefix("git version ")?.trim();
    (!v.is_empty()).then(|| v.to_string())
}

/// `v20.11.1` → `20.11.1`.
pub fn parse_node_version(out: &str) -> Option<String> {
    let v = out.trim().trim_start_matches('v');
    v.split('.')
        .next()
        .filter(|m| !m.is_empty() && m.chars().all(|c| c.is_ascii_digit()))
        .map(|_| v.to_string())
}

fn node_major(version: &str) -> Option<u32> {
    version.split('.').next()?.parse().ok()
}

// ---- PATH refresh ----------------------------------------------------------------------

/// `current` followed by each entry of `additions` it lacks, in order. Windows compares
/// entries case-insensitively and ignores a trailing separator.
pub fn merge_path_lists(current: &str, additions: &[String], sep: char, windows: bool) -> String {
    let norm = |s: &str| {
        let t = s.trim().trim_end_matches(['\\', '/']).to_string();
        if windows {
            t.to_lowercase()
        } else {
            t
        }
    };
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for entry in current.split(sep).map(str::to_string).chain(
        additions
            .iter()
            .flat_map(|a| a.split(sep).map(str::to_string).collect::<Vec<_>>()),
    ) {
        if entry.trim().is_empty() {
            continue;
        }
        if seen.insert(norm(&entry)) {
            out.push(entry);
        }
    }
    out.join(&sep.to_string())
}

/// Picks up tools installed since Kai started, for the checks below and for every
/// terminal opened afterwards. An installer changes the PATH saved for the user, not
/// the PATH of programs already running.
///
/// * Windows: re-reads the machine and user `Path` from the registry and adds the
///   new entries to this process (Windows' environment API is thread-safe).
/// * macOS/Linux: asks the login shell for its PATH again and records new folders for
///   shells started from now on (never `setenv`, see `kai_cli::prepend_current_process_path`);
///   Homebrew's folder is added too, as a fresh install is not on PATH until the
///   user runs its `shellenv` lines.
pub fn refresh_path() {
    #[cfg(target_os = "windows")]
    {
        let machine = read_registry_path(true);
        let user = read_registry_path(false);
        let additions: Vec<String> = [machine, user].into_iter().flatten().collect();
        if !additions.is_empty() {
            let current = std::env::var("PATH").unwrap_or_default();
            let merged = merge_path_lists(&current, &additions, ';', true);
            if merged != current {
                crate::kai_cli::replace_windows_process_path(&merged);
            }
        }
    }
    #[cfg(unix)]
    {
        let mut dirs: Vec<String> = Vec::new();
        if let Some(login) = crate::login_path::read_login_shell_path() {
            dirs.extend(login.split(':').map(str::to_string));
        }
        for d in [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/home/linuxbrew/.linuxbrew/bin",
        ] {
            dirs.push(d.to_string());
        }
        for dir in dirs {
            if dir.is_empty() || !Path::new(&dir).is_dir() {
                continue;
            }
            let effective = crate::kai_cli::spawn_path_with_extras()
                .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
            if !crate::kai_cli::path_contains_dir(&effective, &dir) {
                crate::kai_cli::prepend_current_process_path(Path::new(&dir));
            }
        }
    }
    crate::git::forget_git_availability();
}

/// The machine (`HKLM\...\Session Manager\Environment`) or user (`HKCU\Environment`)
/// `Path`, with `%VAR%` references expanded. `None` when absent or unreadable.
#[cfg(target_os = "windows")]
fn read_registry_path(machine: bool) -> Option<String> {
    use windows_sys::Win32::Foundation::{ERROR_MORE_DATA, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegGetValueW, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };
    let (root, key) = if machine {
        (
            HKEY_LOCAL_MACHINE,
            "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment\0",
        )
    } else {
        (HKEY_CURRENT_USER, "Environment\0")
    };
    let subkey: Vec<u16> = key.encode_utf16().collect();
    let value: Vec<u16> = "Path\0".encode_utf16().collect();
    // Without RRF_NOEXPAND, RegGetValueW expands REG_EXPAND_SZ values itself.
    let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ;
    for _ in 0..4 {
        let mut size: u32 = 0;
        // SAFETY: NUL-terminated UTF-16 strings that outlive the call; a null data pointer
        // with a size out-parameter queries the size.
        let status = unsafe {
            RegGetValueW(
                root,
                subkey.as_ptr(),
                value.as_ptr(),
                flags,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                &mut size,
            )
        };
        if status != ERROR_SUCCESS {
            return None;
        }
        let mut buf: Vec<u16> = vec![0; size as usize / 2 + 2];
        let mut capacity = (buf.len() * 2) as u32;
        // SAFETY: `buf` is writable for `capacity` bytes and outlives the call.
        let status = unsafe {
            RegGetValueW(
                root,
                subkey.as_ptr(),
                value.as_ptr(),
                flags,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut capacity,
            )
        };
        if status == ERROR_MORE_DATA {
            continue;
        }
        if status != ERROR_SUCCESS {
            return None;
        }
        let units = (capacity as usize / 2).saturating_sub(1).min(buf.len());
        return String::from_utf16(&buf[..units])
            .ok()
            .filter(|s| !s.trim().is_empty());
    }
    None
}

// ---- The real probes -------------------------------------------------------------------

/// Looks at this computer.
pub struct LocalProbe;

impl LocalProbe {
    /// Install folders a desktop app's PATH can miss (a GUI launch, or an install
    /// that happened after Kai started).
    fn well_known_dirs() -> Vec<PathBuf> {
        let mut dirs = Vec::new();
        #[cfg(target_os = "windows")]
        {
            let env = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
            if let Some(pf) = env("ProgramFiles") {
                dirs.push(PathBuf::from(&pf).join("Git").join("cmd"));
                dirs.push(PathBuf::from(&pf).join("nodejs"));
            }
            if let Some(local) = env("LOCALAPPDATA") {
                dirs.push(
                    PathBuf::from(&local)
                        .join("Programs")
                        .join("Git")
                        .join("cmd"),
                );
                dirs.push(PathBuf::from(&local).join("Microsoft").join("WindowsApps"));
            }
            if let Some(appdata) = env("APPDATA") {
                dirs.push(PathBuf::from(appdata).join("npm"));
            }
            if let Some(profile) = env("USERPROFILE") {
                dirs.push(PathBuf::from(profile).join("scoop").join("shims"));
            }
            if let Some(pd) = env("ProgramData") {
                dirs.push(PathBuf::from(pd).join("chocolatey").join("bin"));
            }
        }
        #[cfg(not(target_os = "windows"))]
        {
            for d in [
                "/opt/homebrew/bin",
                "/usr/local/bin",
                "/usr/bin",
                "/bin",
                "/usr/sbin",
                "/snap/bin",
                "/home/linuxbrew/.linuxbrew/bin",
            ] {
                dirs.push(PathBuf::from(d));
            }
            if let Ok(home) = std::env::var("HOME") {
                if !home.trim().is_empty() {
                    let h = PathBuf::from(home);
                    for rel in [".local/bin", ".volta/bin", ".npm-global/bin", ".bun/bin"] {
                        dirs.push(h.join(rel));
                    }
                }
            }
        }
        dirs
    }

    fn search_path() -> String {
        crate::kai_cli::spawn_path_with_extras()
            .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default())
    }
}

#[cfg(target_os = "windows")]
fn runnable_in(dir: &Path, name: &str) -> Option<PathBuf> {
    let has_ext = Path::new(name).extension().is_some();
    let names: Vec<String> = if has_ext {
        vec![name.to_string()]
    } else {
        ["exe", "cmd", "bat", "com"]
            .iter()
            .map(|e| format!("{name}.{e}"))
            .collect()
    };
    for n in names {
        let p = dir.join(&n);
        // App execution aliases (winget in WindowsApps) are reparse points that
        // `is_file` can report as missing; their link metadata still exists.
        if p.is_file() || p.symlink_metadata().is_ok_and(|m| !m.is_dir()) {
            return Some(p);
        }
    }
    None
}

#[cfg(not(target_os = "windows"))]
fn runnable_in(dir: &Path, name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    let md = std::fs::metadata(&p).ok()?;
    (md.is_file() && md.permissions().mode() & 0o111 != 0).then_some(p)
}

impl Probe for LocalProbe {
    fn which(&self, name: &str) -> Option<String> {
        let path = Self::search_path();
        std::env::split_paths(&path)
            .filter(|d| !d.as_os_str().is_empty())
            .chain(Self::well_known_dirs())
            .find_map(|d| runnable_in(&d, name))
            .map(|p| p.to_string_lossy().to_string())
    }

    fn output(&self, program: &str, args: &[&str]) -> Option<String> {
        let mut cmd = std::process::Command::new(program);
        cmd.args(args);
        if let Some(path) = crate::kai_cli::spawn_path_with_extras() {
            cmd.env("PATH", path);
        }
        run_bounded(cmd)
    }

    fn exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }

    fn writable(&self, dir: &str) -> bool {
        is_writable_dir(Path::new(dir))
    }

    fn home(&self) -> Option<String> {
        std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .ok()
            .filter(|h| !h.trim().is_empty())
    }
}

#[cfg(unix)]
fn is_writable_dir(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: `c` is a valid NUL-terminated path that outlives the call.
    unsafe { libc::access(c.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(unix))]
fn is_writable_dir(dir: &Path) -> bool {
    std::fs::metadata(dir).is_ok_and(|m| !m.permissions().readonly())
}

/// Runs a probe command with no window, no stdin and a time limit; the first line
/// of its stdout when it exits successfully.
fn run_bounded(mut cmd: std::process::Command) -> Option<String> {
    use std::process::Stdio;
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().ok()?;
    let stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        use std::io::Read;
        let mut buf = Vec::new();
        let _ = stdout.take(64 * 1024).read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).into_owned()
    });
    let started = std::time::Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() >= PROBE_TIMEOUT => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => return None,
        }
    };
    let out = reader.join().ok()?;
    if !status.success() {
        return None;
    }
    out.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(str::to_string)
}

/// Looks at the host of a Flatpak sandbox, where Kai's shells run.
pub struct FlatpakHostProbe;

impl FlatpakHostProbe {
    fn host(args: &[&str]) -> Option<String> {
        let mut cmd = std::process::Command::new("flatpak-spawn");
        cmd.arg("--host").args(args);
        run_bounded(cmd)
    }

    fn host_test(flag: &str, path: &str) -> bool {
        let mut cmd = std::process::Command::new("flatpak-spawn");
        cmd.args(["--host", "test", flag, path]);
        cmd.stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        cmd.status().is_ok_and(|s| s.success())
    }
}

impl Probe for FlatpakHostProbe {
    fn which(&self, name: &str) -> Option<String> {
        // The name is passed as `$1`, never spliced into the script.
        Self::host(&["sh", "-lc", "command -v -- \"$1\"", "sh", name])
            .filter(|p| p.starts_with('/'))
    }

    fn output(&self, program: &str, args: &[&str]) -> Option<String> {
        let mut all = vec![program];
        all.extend_from_slice(args);
        Self::host(&all)
    }

    fn exists(&self, path: &str) -> bool {
        Self::host_test("-e", path)
    }

    fn writable(&self, dir: &str) -> bool {
        Self::host_test("-w", dir)
    }

    fn home(&self) -> Option<String> {
        std::env::var("HOME").ok().filter(|h| !h.trim().is_empty())
    }
}

fn in_flatpak() -> bool {
    cfg!(target_os = "linux") && std::env::var("FLATPAK_ID").is_ok_and(|v| !v.is_empty())
}

/// The report for this machine. `refresh` first picks up tools installed since Kai
/// started (slower: may ask the login shell for its PATH), for the Re-check button.
pub fn check_dependencies(refresh: bool) -> DependencyReport {
    let flatpak = in_flatpak();
    if refresh && !flatpak {
        refresh_path();
    }
    if flatpak {
        build_report(Platform::Linux, &FlatpakHostProbe, true)
    } else {
        build_report(Platform::current(), &LocalProbe, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    #[derive(Default)]
    struct Fake {
        on_path: HashMap<&'static str, &'static str>,
        outputs: HashMap<String, &'static str>,
        files: Vec<&'static str>,
        writable: Vec<&'static str>,
    }

    impl Fake {
        fn with(mut self, name: &'static str, path: &'static str) -> Self {
            self.on_path.insert(name, path);
            self
        }
        fn out(mut self, program: &str, args: &[&str], out: &'static str) -> Self {
            self.outputs
                .insert(format!("{program} {}", args.join(" ")), out);
            self
        }
    }

    impl Probe for Fake {
        fn which(&self, name: &str) -> Option<String> {
            self.on_path.get(name).map(|p| p.to_string())
        }
        fn output(&self, program: &str, args: &[&str]) -> Option<String> {
            self.outputs
                .get(&format!("{program} {}", args.join(" ")))
                .map(|s| s.to_string())
        }
        fn exists(&self, path: &str) -> bool {
            self.files.contains(&path)
        }
        fn writable(&self, dir: &str) -> bool {
            self.writable.contains(&dir)
        }
        fn home(&self) -> Option<String> {
            None
        }
    }

    fn item<'a>(r: &'a DependencyReport, id: &str) -> &'a DependencyStatus {
        r.items.iter().find(|i| i.id == id).unwrap()
    }

    #[test]
    fn a_clean_windows_with_winget_gets_winget_commands_for_everything_missing() {
        let probe = Fake::default().with(
            "winget",
            r"C:\Users\u\AppData\Local\Microsoft\WindowsApps\winget.exe",
        );
        let r = build_report(Platform::Windows, &probe, false);
        assert_eq!(r.package_manager.as_deref(), Some("winget"));
        let git = item(&r, "git");
        assert!(!git.available);
        assert!(git
            .install
            .as_ref()
            .unwrap()
            .command
            .starts_with("winget install --id Git.Git -e"));
        let node = item(&r, "node");
        assert!(node
            .install
            .as_ref()
            .unwrap()
            .command
            .contains("OpenJS.NodeJS.LTS"));
        // AI CLIs wait for Node.js.
        let claude = item(&r, "claude");
        assert!(claude.install.is_none());
        assert_eq!(
            claude.problem.as_deref(),
            Some("Install Node.js and npm first.")
        );
    }

    #[test]
    fn windows_ai_cli_installs_use_npm_cmd_so_powershell_execution_policy_cannot_block_them() {
        let probe = Fake::default()
            .with("node", r"C:\Program Files\nodejs\node.exe")
            .with("npm", r"C:\Program Files\nodejs\npm.cmd")
            .out(
                r"C:\Program Files\nodejs\node.exe",
                &["--version"],
                "v22.11.0",
            );
        let r = build_report(Platform::Windows, &probe, false);
        let node = item(&r, "node");
        assert!(node.available && node.problem.is_none() && node.install.is_none());
        assert_eq!(node.version.as_deref(), Some("22.11.0"));
        assert_eq!(
            item(&r, "claude").install.as_ref().unwrap().command,
            "npm.cmd install -g @anthropic-ai/claude-code"
        );
    }

    #[test]
    fn windows_falls_back_to_scoop_then_chocolatey_then_download_links() {
        let scoop = Fake::default().with("scoop", r"C:\Users\u\scoop\shims\scoop.cmd");
        let r = build_report(Platform::Windows, &scoop, false);
        assert_eq!(
            item(&r, "git").install.as_ref().unwrap().command,
            "scoop install git"
        );

        let choco = Fake::default().with("choco", r"C:\ProgramData\chocolatey\bin\choco.exe");
        let r = build_report(Platform::Windows, &choco, false);
        let plan = item(&r, "git").install.clone().unwrap();
        assert_eq!(plan.command, "choco install git -y");
        assert!(plan.needs_admin);

        let r = build_report(Platform::Windows, &Fake::default(), false);
        assert!(item(&r, "git").install.is_none());
        assert_eq!(
            item(&r, "git").manual_url,
            "https://git-scm.com/download/win"
        );
        assert!(r.notes[0].contains("winget"));
    }

    #[test]
    fn macos_without_command_line_tools_treats_the_git_stub_as_missing() {
        let probe = Fake::default().with("git", "/usr/bin/git");
        let r = build_report(Platform::Macos, &probe, false);
        let git = item(&r, "git");
        assert!(!git.available);
        assert!(git
            .problem
            .as_deref()
            .unwrap()
            .contains("Command Line Tools"));
        assert_eq!(
            git.install.as_ref().unwrap().command,
            "xcode-select --install"
        );
        // No Homebrew: Node.js has only the download link.
        assert!(item(&r, "node").install.is_none());
        assert!(r.notes[0].contains("brew.sh"));
    }

    #[test]
    fn macos_with_command_line_tools_reports_git_and_uses_homebrew_for_node() {
        let probe = Fake::default()
            .with("git", "/usr/bin/git")
            .with("brew", "/opt/homebrew/bin/brew")
            .out(
                "xcode-select",
                &["-p"],
                "/Library/Developer/CommandLineTools",
            )
            .out(
                "/usr/bin/git",
                &["--version"],
                "git version 2.39.5 (Apple Git-154)",
            );
        let r = build_report(Platform::Macos, &probe, false);
        let git = item(&r, "git");
        assert!(git.available);
        assert_eq!(git.version.as_deref(), Some("2.39.5 (Apple Git-154)"));
        assert!(item(&r, "node")
            .install
            .as_ref()
            .unwrap()
            .command
            .ends_with("brew install node"));
    }

    #[test]
    fn a_fresh_homebrew_not_on_path_is_called_by_its_full_path() {
        let mut probe = Fake::default();
        probe.files.push("/opt/homebrew/bin/brew");
        let pm = find_package_manager(Platform::Macos, &probe).unwrap();
        assert_eq!(pm.invocation, "/opt/homebrew/bin/brew");
        assert_eq!(
            node_install(Platform::Macos, Some(&pm)).unwrap().command,
            "/opt/homebrew/bin/brew install node"
        );
    }

    #[test]
    fn linux_picks_the_distribution_package_manager() {
        for (program, git_cmd, node_cmd) in [
            (
                "apt-get",
                "sudo apt-get update && sudo apt-get install -y git",
                "sudo apt-get update && sudo apt-get install -y nodejs npm",
            ),
            (
                "dnf",
                "sudo dnf install -y git",
                "sudo dnf install -y nodejs npm",
            ),
            (
                "pacman",
                "sudo pacman -S --needed --noconfirm git",
                "sudo pacman -S --needed --noconfirm nodejs npm",
            ),
            (
                "zypper",
                "sudo zypper --non-interactive install git",
                "sudo zypper --non-interactive install nodejs-default npm-default",
            ),
            ("apk", "sudo apk add git", "sudo apk add nodejs npm"),
        ] {
            let probe = Fake::default().with(program, "/usr/bin/x");
            let r = build_report(Platform::Linux, &probe, false);
            let git = item(&r, "git").install.clone().unwrap();
            assert_eq!(git.command, git_cmd);
            assert!(git.needs_admin);
            assert_eq!(item(&r, "node").install.as_ref().unwrap().command, node_cmd);
        }
    }

    #[test]
    fn dnf_wins_over_its_yum_alias() {
        let probe = Fake::default()
            .with("yum", "/usr/bin/yum")
            .with("dnf", "/usr/bin/dnf");
        assert_eq!(
            find_package_manager(Platform::Linux, &probe)
                .unwrap()
                .manager,
            PackageManager::Dnf
        );
    }

    #[test]
    fn an_old_node_or_a_missing_npm_is_reported_and_blocks_ai_cli_installs() {
        let old = Fake::default()
            .with("apt-get", "/usr/bin/apt-get")
            .with("node", "/usr/bin/node")
            .with("npm", "/usr/bin/npm")
            .out("/usr/bin/node", &["--version"], "v12.22.9");
        let r = build_report(Platform::Linux, &old, false);
        let node = item(&r, "node");
        assert!(node.problem.as_deref().unwrap().contains("too old"));
        assert!(node
            .install
            .as_ref()
            .unwrap()
            .note
            .as_deref()
            .unwrap()
            .contains("nodejs.org"));
        assert!(item(&r, "codex").install.is_none());

        let no_npm = Fake::default().with("node", "/usr/bin/node").out(
            "/usr/bin/node",
            &["--version"],
            "v20.1.0",
        );
        let r = build_report(Platform::Linux, &no_npm, false);
        assert!(!item(&r, "node").available);
        assert!(item(&r, "node")
            .problem
            .as_deref()
            .unwrap()
            .contains("npm is missing"));
    }

    #[test]
    fn npm_uses_sudo_only_when_the_global_folder_is_not_writable() {
        let root_owned = Fake::default()
            .with("node", "/usr/bin/node")
            .with("npm", "/usr/bin/npm")
            .out("/usr/bin/node", &["--version"], "v20.1.0");
        let r = build_report(Platform::Linux, &root_owned, false);
        let plan = item(&r, "gemini").install.clone().unwrap();
        assert_eq!(plan.command, "sudo npm install -g @google/gemini-cli");
        assert!(plan.needs_admin);

        let mut brew = Fake::default()
            .with("node", "/opt/homebrew/bin/node")
            .with("npm", "/opt/homebrew/bin/npm")
            .out("/opt/homebrew/bin/node", &["--version"], "v22.0.0");
        brew.files.push("/opt/homebrew/lib/node_modules");
        brew.writable.push("/opt/homebrew/lib/node_modules");
        let r = build_report(Platform::Macos, &brew, false);
        assert_eq!(
            item(&r, "gemini").install.as_ref().unwrap().command,
            "npm install -g @google/gemini-cli"
        );
    }

    #[test]
    fn installed_tools_offer_no_install() {
        let probe = Fake::default()
            .with("apt-get", "/usr/bin/apt-get")
            .with("git", "/usr/bin/git")
            .with("claude", "/home/u/.local/bin/claude")
            .out("/usr/bin/git", &["--version"], "git version 2.43.0");
        let r = build_report(Platform::Linux, &probe, false);
        assert!(item(&r, "git").available && item(&r, "git").install.is_none());
        assert_eq!(item(&r, "git").version.as_deref(), Some("2.43.0"));
        assert!(item(&r, "claude").available);
    }

    #[test]
    fn a_clean_machine_gets_one_command_for_every_missing_core_tool() {
        let winget = Fake::default().with("winget", r"C:\winget.exe");
        let r = build_report(Platform::Windows, &winget, false);
        let all = r.install_missing.as_ref().unwrap();
        assert_eq!(all.ids, ["git", "node"]);
        assert_eq!(
            all.plan.command,
            format!(
                "cmd /c \"winget install --id Git.Git {WINGET_FLAGS} & winget install --id OpenJS.NodeJS.LTS {WINGET_FLAGS}\""
            )
        );
        assert_eq!(
            all.plan.note.as_deref(),
            Some("Windows may ask for permission to install.")
        );

        let apt = Fake::default().with("apt-get", "/usr/bin/apt-get");
        let r = build_report(Platform::Linux, &apt, false);
        assert_eq!(
            r.install_missing.unwrap().plan.command,
            "sudo apt-get update && sudo apt-get install -y git nodejs npm"
        );

        let brew = Fake::default().with("brew", "/usr/local/bin/brew");
        let r = build_report(Platform::Macos, &brew, false);
        assert_eq!(
            r.install_missing.unwrap().plan.command,
            "brew install git node"
        );

        let scoop = Fake::default().with("scoop", r"C:\scoop.cmd");
        let r = build_report(Platform::Windows, &scoop, false);
        assert_eq!(
            r.install_missing.unwrap().plan.command,
            "scoop install git nodejs-lts"
        );
    }

    #[test]
    fn the_combined_install_skips_what_is_already_installed() {
        // Git present, Node.js missing: only Node.js is installed.
        let probe = Fake::default()
            .with("apt-get", "/usr/bin/apt-get")
            .with("git", "/usr/bin/git");
        let all = build_report(Platform::Linux, &probe, false)
            .install_missing
            .unwrap();
        assert_eq!(all.ids, ["node"]);
        assert_eq!(
            all.plan.command,
            "sudo apt-get update && sudo apt-get install -y nodejs npm"
        );

        // Single winget install: no `cmd /c` wrapper.
        let probe = Fake::default()
            .with("winget", r"C:\winget.exe")
            .with(
                "node",
                r"C:
odejs
ode.exe",
            )
            .with(
                "npm",
                r"C:
odejs
pm.cmd",
            )
            .out(
                r"C:
odejs
ode.exe",
                &["--version"],
                "v22.11.0",
            );
        let all = build_report(Platform::Windows, &probe, false)
            .install_missing
            .unwrap();
        assert_eq!(all.ids, ["git"]);
        assert_eq!(
            all.plan.command,
            format!("winget install --id Git.Git {WINGET_FLAGS}")
        );

        // Everything installed: nothing to install, AI CLIs never count.
        let probe = Fake::default()
            .with("apt-get", "/usr/bin/apt-get")
            .with("git", "/usr/bin/git")
            .with("node", "/usr/bin/node")
            .with("npm", "/usr/bin/npm")
            .out("/usr/bin/node", &["--version"], "v20.10.0");
        let r = build_report(Platform::Linux, &probe, false);
        assert!(item(&r, "claude").install.is_some());
        assert!(r.install_missing.is_none());
    }

    #[test]
    fn macos_without_homebrew_combines_only_what_it_can_install() {
        let probe = Fake::default().with("git", "/usr/bin/git");
        let all = build_report(Platform::Macos, &probe, false)
            .install_missing
            .unwrap();
        assert_eq!(all.ids, ["git"]);
        assert_eq!(all.plan.command, "xcode-select --install");
    }

    #[test]
    fn every_linked_page_is_allowed_by_the_url_opener() {
        for platform in [Platform::Windows, Platform::Macos, Platform::Linux] {
            for item in build_report(platform, &Fake::default(), false).items {
                assert!(is_download_page(&item.manual_url), "{}", item.manual_url);
                assert!(crate::shell::validate_external_url(&item.manual_url).is_ok());
            }
        }
        assert!(!is_download_page("https://evil.example/download"));
        assert!(!is_download_page("https://nodejs.org/en/download?x=1"));
    }

    #[test]
    fn npmrc_prefix_detection() {
        assert!(npmrc_sets_prefix("prefix=/home/u/.npm-global\n"));
        assert!(npmrc_sets_prefix("  prefix = ~/.npm \n"));
        assert!(!npmrc_sets_prefix(
            "# prefix=/x\n;prefix=/y\nregistry=https://r\n"
        ));
        assert!(!npmrc_sets_prefix("prefix=\n"));
    }

    #[test]
    fn version_parsing() {
        assert_eq!(
            parse_git_version("git version 2.47.1.windows.1").as_deref(),
            Some("2.47.1.windows.1")
        );
        assert_eq!(parse_git_version("xcrun: error"), None);
        assert_eq!(parse_node_version("v20.11.1\n").as_deref(), Some("20.11.1"));
        assert_eq!(parse_node_version("garbage"), None);
        assert_eq!(node_major("18.0.0"), Some(18));
    }

    #[test]
    fn path_merge_appends_only_new_entries() {
        assert_eq!(
            merge_path_lists(
                r"C:\Windows;C:\Tools\",
                &[
                    r"c:\windows;C:\Program Files\Git\cmd".to_string(),
                    r"C:\tools".to_string()
                ],
                ';',
                true
            ),
            r"C:\Windows;C:\Tools\;C:\Program Files\Git\cmd"
        );
        assert_eq!(
            merge_path_lists(
                "/usr/bin:/bin",
                &["/opt/homebrew/bin:/usr/bin".to_string()],
                ':',
                false
            ),
            "/usr/bin:/bin:/opt/homebrew/bin"
        );
    }

    #[test]
    fn the_local_report_never_panics() {
        let r = check_dependencies(false);
        assert_eq!(r.items.len(), 2 + AI_CLIS.len());
    }
}
