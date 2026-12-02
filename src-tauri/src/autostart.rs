//! Cross-platform "launch at startup" (autostart) support.
//!
//! OS-native mechanisms, no new dependencies. Each one is the earliest
//! per-user start the OS offers without admin rights, so Kai opens among the
//! first apps after sign-in rather than behind everything else:
//! - Windows: a per-user Task Scheduler logon task `KaiTerminal` (via
//!   `schtasks.exe`). It fires at sign-in, before Explorer works through the
//!   `Run` key one entry at a time.
//! - Linux: `~/.config/autostart/com.kai.terminal.desktop` (XDG Autostart,
//!   honors `$XDG_CONFIG_HOME`), with no start delay and KDE's earlier
//!   "desktop services" phase. AppImages register the `.AppImage` file, not
//!   the temporary mount the binary runs from.
//! - macOS: `~/Library/LaunchAgents/com.kai.terminal.plist` (`RunAtLoad`,
//!   interactive priority). launchd loads it at login, before loginwindow
//!   opens Login Items. A translocated or disk-image copy is refused, since
//!   that path is gone after a restart.
//!
//! `refresh_autostart` runs at app start (release builds only): it moves old
//! Windows `Run` key installs to the logon task and rewrites a Linux/macOS
//! entry whose app path or settings are out of date.
//!
//! All file-based paths resolve the home directory from env at call time so
//! unit tests can redirect them with temp env vars. Mutating the real user
//! registry/autostart entries happens only through the two public entry
//! points below, which are exposed as Tauri commands.

use crate::error::TerminalError;

pub const AUTOSTART_APP_NAME: &str = "KaiTerminal";
pub const AUTOSTART_LINUX_DESKTOP_FILENAME: &str = "com.kai.terminal.desktop";
pub const AUTOSTART_MACOS_PLIST_FILENAME: &str = "com.kai.terminal.plist";

/// Returns true when launch-at-startup is currently enabled for this user.
pub fn is_autostart_enabled() -> bool {
    #[cfg(target_os = "windows")]
    {
        is_windows_autostart_enabled()
    }
    #[cfg(target_os = "linux")]
    {
        linux_autostart_file()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .is_some_and(|body| linux_desktop_is_enabled(&body))
    }
    #[cfg(target_os = "macos")]
    {
        macos_autostart_file().is_some_and(|p| p.exists())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

/// Enables or disables launch-at-startup for the current user.
pub fn set_autostart_enabled(enabled: bool) -> Result<(), TerminalError> {
    if !enabled {
        // Turning it off never needs the app path (and must still work from
        // a translocated or disk-image copy).
        return set_autostart_enabled_with_exe(false, "");
    }
    let exe = autostart_exe()?;
    set_autostart_enabled_with_exe(true, &exe)
}

/// The path the OS should launch at sign-in.
fn autostart_exe() -> Result<String, TerminalError> {
    // An AppImage runs from a temporary FUSE mount that is gone after it
    // exits; `$APPIMAGE` is the real `.AppImage` file.
    #[cfg(target_os = "linux")]
    if let Some(appimage) = std::env::var("APPIMAGE")
        .ok()
        .filter(|v| !v.trim().is_empty())
    {
        return Ok(appimage);
    }
    let exe = std::env::current_exe()
        .map(|p| p.to_string_lossy().to_string())
        .map_err(|e| TerminalError::AutostartFailed(format!("Cannot resolve app path: {}", e)))?;
    #[cfg(target_os = "macos")]
    check_macos_launch_path(&exe)?;
    Ok(exe)
}

/// A quarantined app opened from Downloads runs from a random, read-only
/// "translocated" copy, and one opened from a mounted .dmg lives under
/// `/Volumes`; neither path exists after a restart.
#[cfg(any(target_os = "macos", test))]
fn check_macos_launch_path(exe: &str) -> Result<(), TerminalError> {
    if exe.contains("/AppTranslocation/") || exe.starts_with("/Volumes/") {
        return Err(TerminalError::AutostartFailed(
            "Move Kai Terminal to the Applications folder and open it from there, then turn this on again".into(),
        ));
    }
    Ok(())
}

/// Brings an existing autostart entry up to date at app start: an old
/// Windows `Run` value (starts late) becomes the logon task, and a Linux or
/// macOS entry with an old app path or old settings is rewritten. Never turns
/// autostart on for a user who has it off, and skips debug builds so a dev run
/// does not point the entry at `target/debug`.
pub fn refresh_autostart() {
    if cfg!(debug_assertions) {
        return;
    }
    let Ok(exe) = autostart_exe() else {
        return;
    };
    #[cfg(target_os = "windows")]
    {
        if windows_run_value_exists() && !windows_task_exists() {
            let _ = set_windows_autostart(true, &exe);
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(body) = linux_autostart_file().and_then(|p| std::fs::read_to_string(p).ok()) {
            if linux_desktop_is_enabled(&body) && body != linux_desktop_contents(&exe) {
                let _ = set_linux_autostart(true, &exe);
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(body) = macos_autostart_file().and_then(|p| std::fs::read_to_string(p).ok()) {
            if body != macos_plist_contents(&exe) {
                let _ = set_macos_autostart(true, &exe);
            }
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = exe;
    }
}

fn set_autostart_enabled_with_exe(enabled: bool, exe_path: &str) -> Result<(), TerminalError> {
    // A NUL or line break would cut the path short or break the entry file.
    if enabled && exe_path.contains(['\0', '\n', '\r']) {
        return Err(TerminalError::AutostartFailed(
            "App path contains a NUL byte or line break".into(),
        ));
    }
    #[cfg(target_os = "windows")]
    {
        set_windows_autostart(enabled, exe_path)
    }
    #[cfg(target_os = "linux")]
    {
        set_linux_autostart(enabled, exe_path)
    }
    #[cfg(target_os = "macos")]
    {
        set_macos_autostart(enabled, exe_path)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = (enabled, exe_path);
        Err(TerminalError::AutostartFailed(
            "Autostart is not supported on this platform".into(),
        ))
    }
}

// ---------------------------------------------------------------------------
// Windows (Task Scheduler logon task, zero new crates)
// ---------------------------------------------------------------------------
//
// Explorer works through the `Run` key one entry at a time after the desktop
// is up, so an app added last starts last. A per-user logon task fires as soon
// as the user signs in, before Explorer reaches the `Run` key, so Kai opens
// among the first apps. Registering a task for your own account needs no
// admin rights. The old `Run` value is removed when the task is written, and
// `refresh_autostart` moves existing installs over on start-up.

#[cfg(target_os = "windows")]
const WINDOWS_RUN_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run";

#[cfg(target_os = "windows")]
fn hide_console(cmd: &mut std::process::Command) {
    use std::os::windows::process::CommandExt;
    cmd.creation_flags(0x08000000);
}

#[cfg(target_os = "windows")]
fn run_quiet(program: &str, args: &[&str]) -> std::io::Result<std::process::ExitStatus> {
    let mut c = std::process::Command::new(program);
    c.args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    hide_console(&mut c);
    c.status()
}

#[cfg(target_os = "windows")]
fn windows_run_value_exists() -> bool {
    run_quiet("reg", &["query", WINDOWS_RUN_KEY, "/v", AUTOSTART_APP_NAME])
        .is_ok_and(|s| s.success())
}

#[cfg(target_os = "windows")]
fn windows_task_exists() -> bool {
    run_quiet("schtasks", &["/Query", "/TN", AUTOSTART_APP_NAME]).is_ok_and(|s| s.success())
}

#[cfg(target_os = "windows")]
fn is_windows_autostart_enabled() -> bool {
    windows_task_exists() || windows_run_value_exists()
}

#[cfg(target_os = "windows")]
fn windows_current_user() -> Option<String> {
    let user = std::env::var("USERNAME")
        .ok()
        .filter(|v| !v.trim().is_empty())?;
    match std::env::var("USERDOMAIN")
        .ok()
        .filter(|v| !v.trim().is_empty())
    {
        Some(domain) => Some(format!("{}\\{}", domain, user)),
        None => Some(user),
    }
}

#[cfg(any(target_os = "windows", target_os = "macos", test))]
fn xml_escape_text(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// Task Scheduler XML for a per-user logon task that starts `exe_path` with
/// no delay, no time limit and no battery conditions.
#[cfg(any(target_os = "windows", test))]
fn windows_task_xml(user: &str, exe_path: &str) -> String {
    let user = xml_escape_text(user);
    let exe = xml_escape_text(exe_path.trim_matches('"'));
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Kai Terminal - launch at sign-in</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>{user}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>4</Priority>
  </Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command></Exec></Actions>
</Task>
"#
    )
}

#[cfg(target_os = "windows")]
fn create_windows_task(exe_path: &str) -> Result<(), TerminalError> {
    let user = windows_current_user()
        .ok_or_else(|| TerminalError::AutostartFailed("Cannot resolve the current user".into()))?;
    let xml = windows_task_xml(&user, exe_path);
    let path = std::env::temp_dir().join(format!("kai-autostart-{}.xml", std::process::id()));
    // schtasks reads UTF-16 LE XML with a BOM.
    let mut bytes = vec![0xFF, 0xFE];
    bytes.extend(xml.encode_utf16().flat_map(|u| u.to_le_bytes()));
    std::fs::write(&path, bytes)
        .map_err(|e| TerminalError::AutostartFailed(format!("Cannot write task file: {}", e)))?;
    let path_str = path.to_string_lossy().to_string();
    let status = run_quiet(
        "schtasks",
        &[
            "/Create",
            "/TN",
            AUTOSTART_APP_NAME,
            "/XML",
            &path_str,
            "/F",
        ],
    );
    let _ = std::fs::remove_file(&path);
    schtasks_result(status)
}

#[cfg(target_os = "windows")]
fn schtasks_result(status: std::io::Result<std::process::ExitStatus>) -> Result<(), TerminalError> {
    match status {
        Ok(s) if s.success() => Ok(()),
        Ok(s) => Err(TerminalError::AutostartFailed(format!(
            "schtasks exited with status {}",
            s
        ))),
        Err(e) => Err(TerminalError::AutostartFailed(format!(
            "Failed to run schtasks: {}",
            e
        ))),
    }
}

#[cfg(target_os = "windows")]
fn set_windows_autostart(enabled: bool, exe_path: &str) -> Result<(), TerminalError> {
    if enabled {
        if exe_path.contains('\0') {
            return Err(TerminalError::AutostartFailed(
                "App path contains NUL byte".into(),
            ));
        }
        create_windows_task(exe_path)?;
    } else if windows_task_exists() {
        schtasks_result(run_quiet(
            "schtasks",
            &["/Delete", "/TN", AUTOSTART_APP_NAME, "/F"],
        ))?;
    }
    // Either way the old `Run` value goes: the task replaces it, and a
    // disable must stop both. Deleting a missing value is a harmless no-op.
    let _ = run_quiet(
        "reg",
        &["delete", WINDOWS_RUN_KEY, "/v", AUTOSTART_APP_NAME, "/f"],
    );
    Ok(())
}

// ---------------------------------------------------------------------------
// Linux (XDG Autostart .desktop file)
// ---------------------------------------------------------------------------

#[cfg(target_os = "linux")]
fn linux_autostart_dir() -> Option<std::path::PathBuf> {
    let base = std::env::var("XDG_CONFIG_HOME")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var("HOME")
                .ok()
                .filter(|v| !v.trim().is_empty())
                .map(|h| std::path::Path::new(&h).join(".config"))
        })?;
    Some(base.join("autostart"))
}

#[cfg(target_os = "linux")]
fn linux_autostart_file() -> Option<std::path::PathBuf> {
    linux_autostart_dir().map(|d| d.join(AUTOSTART_LINUX_DESKTOP_FILENAME))
}

/// The `Exec=` value for one quoted path, escaped per the Desktop Entry
/// spec: inside quotes `"`, `` ` ``, `$` and `\` take a backslash, the
/// value's own string escaping doubles every backslash, and `%` is doubled.
#[cfg(any(target_os = "linux", test))]
fn linux_exec_value(exe_path: &str) -> String {
    let mut out = String::from("\"");
    for c in exe_path.chars() {
        match c {
            '"' | '`' | '$' => {
                out.push_str("\\\\");
                out.push(c);
            }
            '\\' => out.push_str("\\\\\\\\"),
            '%' => out.push_str("%%"),
            _ => out.push(c),
        }
    }
    out.push('"');
    out
}

/// GNOME, MATE, XFCE and Cinnamon start every autostart app together once
/// the session is up (no delay set here); KDE phase 1 runs before the
/// default application phase 2.
#[cfg(any(target_os = "linux", test))]
fn linux_desktop_contents(exe_path: &str) -> String {
    format!(
        "[Desktop Entry]\nType=Application\nName=Kai Terminal\nComment=Kai Terminal - launch at startup\nExec={}\nTerminal=false\nCategories=System;TerminalEmulator;\nX-GNOME-Autostart-enabled=true\nX-GNOME-Autostart-Delay=0\nX-MATE-Autostart-Delay=0\nX-KDE-autostart-phase=1\n",
        linux_exec_value(exe_path)
    )
}

/// A desktop's own "turn off" for an autostart entry leaves the file in
/// place with `Hidden=true` or `X-GNOME-Autostart-enabled=false`.
#[cfg(any(target_os = "linux", test))]
fn linux_desktop_is_enabled(body: &str) -> bool {
    !body.lines().map(str::trim).any(|line| {
        line.eq_ignore_ascii_case("Hidden=true")
            || line.eq_ignore_ascii_case("X-GNOME-Autostart-enabled=false")
    })
}

#[cfg(target_os = "linux")]
fn set_linux_autostart(enabled: bool, exe_path: &str) -> Result<(), TerminalError> {
    let file = linux_autostart_file().ok_or_else(|| {
        TerminalError::AutostartFailed("Cannot resolve ~/.config/autostart".into())
    })?;
    if !enabled {
        if file.exists() {
            std::fs::remove_file(&file).map_err(|e| {
                TerminalError::AutostartFailed(format!("Cannot remove {}: {}", file.display(), e))
            })?;
        }
        return Ok(());
    }
    if exe_path.contains('\0') {
        return Err(TerminalError::AutostartFailed(
            "App path contains NUL byte".into(),
        ));
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            TerminalError::AutostartFailed(format!("Cannot create {}: {}", parent.display(), e))
        })?;
    }
    std::fs::write(&file, linux_desktop_contents(exe_path)).map_err(|e| {
        TerminalError::AutostartFailed(format!("Cannot write {}: {}", file.display(), e))
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------
// macOS (LaunchAgent plist)
// ---------------------------------------------------------------------------

#[cfg(target_os = "macos")]
fn macos_autostart_file() -> Option<std::path::PathBuf> {
    let home = std::env::var("HOME")
        .ok()
        .filter(|v| !v.trim().is_empty())?;
    Some(
        std::path::Path::new(&home)
            .join("Library")
            .join("LaunchAgents")
            .join(AUTOSTART_MACOS_PLIST_FILENAME),
    )
}

/// `Interactive` keeps launchd from throttling the start like a background
/// job; `Aqua` limits it to GUI logins (not SSH sessions); `KeepAlive` off
/// so quitting Kai does not relaunch it.
#[cfg(any(target_os = "macos", test))]
fn macos_plist_contents(exe_path: &str) -> String {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n<plist version=\"1.0\">\n<dict>\n\t<key>Label</key>\n\t<string>com.kai.terminal</string>\n\t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{}</string>\n\t</array>\n\t<key>RunAtLoad</key>\n\t<true/>\n\t<key>KeepAlive</key>\n\t<false/>\n\t<key>ProcessType</key>\n\t<string>Interactive</string>\n\t<key>LimitLoadToSessionType</key>\n\t<string>Aqua</string>\n</dict>\n</plist>\n",
        xml_escape_text(exe_path)
    )
}

#[cfg(target_os = "macos")]
fn set_macos_autostart(enabled: bool, exe_path: &str) -> Result<(), TerminalError> {
    let file = macos_autostart_file().ok_or_else(|| {
        TerminalError::AutostartFailed("Cannot resolve ~/Library/LaunchAgents".into())
    })?;
    if !enabled {
        if file.exists() {
            std::fs::remove_file(&file).map_err(|e| {
                TerminalError::AutostartFailed(format!("Cannot remove {}: {}", file.display(), e))
            })?;
        }
        return Ok(());
    }
    if exe_path.contains('\0') {
        return Err(TerminalError::AutostartFailed(
            "App path contains NUL byte".into(),
        ));
    }
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent).map_err(|e| {
            TerminalError::AutostartFailed(format!("Cannot create {}: {}", parent.display(), e))
        })?;
    }
    std::fs::write(&file, macos_plist_contents(exe_path)).map_err(|e| {
        TerminalError::AutostartFailed(format!("Cannot write {}: {}", file.display(), e))
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_autostart_entry_points_do_not_panic() {
        let _env = crate::test_support::lock_test_env();
        // Read-only probe must never panic on any OS.
        let _ = is_autostart_enabled();
    }

    #[test]
    fn test_set_autostart_rejects_nul_path() {
        let _env = crate::test_support::lock_test_env();
        let err = set_autostart_enabled_with_exe(true, "bad\0path")
            .expect_err("NUL path must be rejected");
        assert!(err.to_string().contains("NUL"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn test_linux_desktop_roundtrip_in_temp_xdg_home() {
        let _env = crate::test_support::lock_test_env();
        let tmp = std::env::temp_dir().join(format!("kai-autostart-test-{}", std::process::id()));
        let old_xdg = std::env::var("XDG_CONFIG_HOME").ok();
        // SAFETY: process env mutation, serialized by the shared test lock
        // and restored below (never `remove_var` a pre-existing value).
        unsafe {
            std::env::set_var("XDG_CONFIG_HOME", &tmp);
        }
        let exe = "/opt/kai/kai";
        set_autostart_enabled_with_exe(true, exe).expect("enable");
        let file = linux_autostart_file().expect("path");
        assert!(file.exists(), "desktop file must exist after enable");
        let body = std::fs::read_to_string(&file).expect("read");
        assert!(body.contains("[Desktop Entry]"));
        assert!(body.contains(exe));
        assert!(is_autostart_enabled());
        set_autostart_enabled_with_exe(false, exe).expect("disable");
        assert!(!file.exists(), "desktop file must be gone after disable");
        assert!(!is_autostart_enabled());
        let _ = std::fs::remove_dir_all(&tmp);
        match old_xdg {
            Some(v) => unsafe {
                std::env::set_var("XDG_CONFIG_HOME", v);
            },
            None => unsafe {
                std::env::remove_var("XDG_CONFIG_HOME");
            },
        }
    }

    #[test]
    fn test_set_autostart_rejects_line_break_path() {
        let _env = crate::test_support::lock_test_env();
        assert!(set_autostart_enabled_with_exe(true, "/opt/kai\n/kai").is_err());
    }

    #[test]
    fn test_linux_desktop_contents_shape() {
        let _env = crate::test_support::lock_test_env();
        let body = linux_desktop_contents("/opt/kai/kai");
        assert!(body.starts_with("[Desktop Entry]\n"));
        assert!(body.contains("\nExec=\"/opt/kai/kai\"\n"));
        assert!(body.contains("X-GNOME-Autostart-enabled=true"));
        assert!(body.contains("X-GNOME-Autostart-Delay=0"));
        assert!(body.contains("X-KDE-autostart-phase=1"));
        assert!(linux_desktop_is_enabled(&body));
    }

    #[test]
    fn test_linux_exec_value_escapes_specials() {
        let _env = crate::test_support::lock_test_env();
        assert_eq!(
            linux_exec_value("/home/a b/My Apps/kai.AppImage"),
            "\"/home/a b/My Apps/kai.AppImage\""
        );
        assert_eq!(linux_exec_value("/x/$y"), "\"/x/\\\\$y\"");
        assert_eq!(linux_exec_value("/x/\"q\""), "\"/x/\\\\\"q\\\\\"\"");
        assert_eq!(linux_exec_value("/x\\y"), "\"/x\\\\\\\\y\"");
        assert_eq!(linux_exec_value("/x/50%"), "\"/x/50%%\"");
    }

    #[test]
    fn test_linux_desktop_disabled_by_desktop_settings() {
        let _env = crate::test_support::lock_test_env();
        assert!(!linux_desktop_is_enabled("[Desktop Entry]\nHidden=true\n"));
        assert!(!linux_desktop_is_enabled(
            "[Desktop Entry]\nX-GNOME-Autostart-enabled=false\n"
        ));
        assert!(linux_desktop_is_enabled("[Desktop Entry]\nHidden=false\n"));
    }

    #[test]
    fn test_macos_plist_contents_shape() {
        let _env = crate::test_support::lock_test_env();
        let body = macos_plist_contents("/Applications/Kai & Co.app/Contents/MacOS/kai");
        assert!(body.contains("<key>RunAtLoad</key>\n\t<true/>"));
        assert!(body.contains("<key>KeepAlive</key>\n\t<false/>"));
        assert!(body.contains("<string>Interactive</string>"));
        assert!(body.contains("<string>Aqua</string>"));
        assert!(body.contains("<string>/Applications/Kai &amp; Co.app/Contents/MacOS/kai</string>"));
        assert!(body.contains("com.kai.terminal"));
    }

    #[test]
    fn test_macos_refuses_translocated_or_dmg_path() {
        let _env = crate::test_support::lock_test_env();
        assert!(check_macos_launch_path(
            "/private/var/folders/x/AppTranslocation/ABC/d/Kai.app/Contents/MacOS/kai"
        )
        .is_err());
        assert!(check_macos_launch_path("/Volumes/Kai/Kai.app/Contents/MacOS/kai").is_err());
        assert!(check_macos_launch_path("/Applications/Kai.app/Contents/MacOS/kai").is_ok());
    }

    #[test]
    fn test_windows_task_xml_shape() {
        let _env = crate::test_support::lock_test_env();
        let xml = windows_task_xml("DOM\\me", "\"C:\\Program Files\\Kai & Co\\kai.exe\"");
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<UserId>DOM\\me</UserId>"));
        assert!(xml.contains("<Command>C:\\Program Files\\Kai &amp; Co\\kai.exe</Command>"));
        assert!(xml.contains("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>"));
        assert!(xml.contains("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>"));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn test_windows_run_key_shape() {
        let _env = crate::test_support::lock_test_env();
        assert!(WINDOWS_RUN_KEY.contains("CurrentVersion\\Run"));
        assert_eq!(AUTOSTART_APP_NAME, "KaiTerminal");
    }
}
