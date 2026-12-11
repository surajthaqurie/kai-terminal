pub mod active_project;
pub mod ai_cli;
pub mod autostart;
#[cfg(feature = "tauri")]
pub mod blocking;
pub mod call_watch;
pub mod cli_guard;
pub mod clipboard;
pub mod close_requests;
pub mod dependencies;
pub mod diagnostics;
pub mod editor_terminal;
pub mod error;
pub mod fonts;
pub mod git;
pub mod integrations;
pub mod intelligence;
pub mod job_runner;
pub mod kai_cli;
pub mod login_path;
pub mod music_relay;
pub mod pty;
pub mod running_work;
pub mod shared_agent;
pub mod shell;
pub mod shutdown;
pub mod snap_layouts;
pub mod terminal_windows;
#[cfg(feature = "tauri")]
pub mod update_verify;
pub mod updater;
pub mod window_policy;

#[cfg(test)]
pub(crate) mod test_support {
    //! Process-wide serialization for tests that read or mutate process
    //! environment (`PATH`/`HOME`/`USERPROFILE`/`XDG_*`/`KAI_*`/`SHELL`/…)
    //! or spawn subprocesses (which inherit that environment).
    //!
    //! Rust runs `#[test]` fns in threads of ONE process with SHARED env.
    //! A test that points `PATH`/`HOME` at a temp dir breaks every
    //! concurrent test that spawns `git`/`sh`/probes or resolves the home
    //! dir (observed as `ENOENT` flakes in the pty/git suites under load).
    //!
    //! Convention (deadlock safety — `std::Mutex` is NOT reentrant):
    //! ONLY `#[test]` fns acquire this lock, as their FIRST statement;
    //! helpers and production code NEVER lock. Waiting time stays OUTSIDE
    //! measured bounds: start any `Instant` AFTER acquiring the guard.
    use std::sync::{Mutex, MutexGuard};

    static TEST_ENV_LOCK: Mutex<()> = Mutex::new(());

    pub(crate) fn lock_test_env() -> MutexGuard<'static, ()> {
        TEST_ENV_LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Fails the calling test, naming the tool, when `program --version` does not run.
    ///
    /// CI2-06: tests used to `return` when `git` or `node` was missing, which Rust reports
    /// as PASSED although nothing was checked. Both are hard prerequisites for working on
    /// this repository (CONTRIBUTING.md), so a missing one is a failure with a cause, never
    /// a silent pass. Tests that need something genuinely optional (a WSL distribution, an
    /// AI CLI, the release signing output) are `#[ignore = "..."]` instead, which the test
    /// report counts and names separately.
    pub(crate) fn require_tool(program: &str) {
        let ran = std::process::Command::new(program)
            .arg("--version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        assert!(
            ran,
            "test prerequisite missing: `{program} --version` did not run. Install {program} \
             and put it on PATH (see CONTRIBUTING.md, Running the tests)."
        );
    }
}

#[cfg(feature = "tauri")]
use std::sync::Arc;

#[cfg(feature = "tauri")]
use ai_cli::{
    check_custom_ai_cli_path, detect_ai_cli_details, detect_ai_clis, get_kai_cli_launch,
    setup_agent_mcp, AgentSetupResult, AiCliDetails, AiCliStatus,
};

#[cfg(feature = "tauri")]
use diagnostics::{build_diagnostics, AiCliSummary};

#[cfg(feature = "tauri")]
use git::{
    discard_git_file, get_git_changes, get_git_diff, get_git_info, run_git_action, stage_git_file,
    unstage_git_file, GitChangesSummary, GitInfo,
};

#[cfg(feature = "tauri")]
use pty::{PtyCreateOptions, PtyManager, PtySessionInfo};
#[cfg(feature = "tauri")]
use shell::{
    detect_available_shells, detect_installed_editors, open_in_editor, EditorInfo, ShellProfile,
};
#[cfg(feature = "tauri")]
use tauri::{AppHandle, Emitter, Manager, State};

/// How long exit waits for terminal children to be reaped before leaving anyway.
#[cfg(feature = "tauri")]
const REAP_BUDGET: std::time::Duration = std::time::Duration::from_millis(1500);

/// Ends the process without ever leaving a frozen window behind.
///
/// Every window is hidden first, so nothing is on screen while teardown runs.
/// Reaping the PTY children can block (closing a Windows pseudo-console waits
/// for its output to drain), and a visible window whose thread is stuck is what
/// Windows paints as a blank "Not Responding" ghost. The reaping runs on its
/// own thread for at most [`REAP_BUDGET`]; then the process exits regardless.
///
/// Runs once: quit requests can race (a second close, the updater's scheduled
/// exit, `ExitRequested`), and every later caller parks here while the first
/// one finishes, so the teardown never runs twice and `exit` is never called
/// from two threads at once.
#[cfg(feature = "tauri")]
pub(crate) fn exit_now(app_handle: &AppHandle) -> ! {
    let lifecycle: State<'_, running_work::Lifecycle> = app_handle.state();
    if !lifecycle.shutdown.claim() {
        loop {
            std::thread::park();
        }
    }
    for window in app_handle.webview_windows().values() {
        let _ = window.hide();
    }
    // The Shared Agent service ends its runs and stops sharing. On its own thread so
    // it never delays the terminals; the closed pipe ends it anyway if the process
    // exits first.
    let service_handle = app_handle.clone();
    std::thread::spawn(move || {
        let service: State<'_, shared_agent::SharedAgentService> = service_handle.state();
        service.stop();
    });
    let handle = app_handle.clone();
    let _ = shutdown::finish_within(REAP_BUDGET, move || {
        let state: State<'_, PtyManager> = handle.state();
        state.close_all();
    });
    std::process::exit(0)
}

/// Reaps every PTY child and terminates the process (see [`exit_now`]).
#[cfg(feature = "tauri")]
pub(crate) fn shutdown_app(app_handle: &AppHandle) {
    exit_now(app_handle)
}

/// Closes the window that asked: the whole app when it is the last terminal window,
/// otherwise only that window (its shells are ended when it is destroyed).
///
/// `acknowledged` are the sessions the page asked the user about and was told to end. The
/// backend checks again, like [`quit_app`] (R4: closing the last window is how Kai quits on
/// Windows and Linux, and it used to end every session with no re-check): when more work is at
/// risk now than that (a command started meanwhile, a shell the page does not show), nothing
/// is closed and the page gets the report to ask about (`work-at-risk:`).
#[cfg(feature = "tauri")]
#[tauri::command]
async fn close_app_window(
    window: tauri::WebviewWindow,
    acknowledged: Vec<String>,
) -> Result<(), error::TerminalError> {
    let app_handle = window.app_handle().clone();
    let report = work_ended_by_closing(&app_handle, window.label());
    if let running_work::Verdict::Confirm(report) =
        running_work::decide(report, Some(&acknowledged))
    {
        return Err(error::TerminalError::WorkAtRisk(report));
    }
    let open = terminal_windows::terminal_window_count(&app_handle);
    if terminal_windows::closing_ends_app(open) {
        shutdown_app(&app_handle);
    } else {
        let _ = window.destroy();
    }
    Ok(())
}

/// The page answers a [`CLOSE_REQUESTED_EVENT`]: it has the question and deals with it (asks
/// the user, then closes through `close_app_window`, or leaves the window open). Without this
/// the close goes ahead after a short wait, so a page that cannot answer never traps the window.
///
/// `scope: "app"` acknowledges the app-wide quit question ([`QUIT_REQUESTED_EVENT`]) instead of
/// this window's close.
#[cfg(feature = "tauri")]
#[tauri::command]
fn close_request_ack(
    window: tauri::WebviewWindow,
    requests: State<'_, close_requests::CloseRequests>,
    scope: Option<String>,
) {
    if scope.as_deref() == Some("app") {
        requests.acknowledge(close_requests::APP_QUIT_KEY);
    } else {
        requests.acknowledge(window.label());
    }
}

/// The sessions closing `label` would end: all of them when it is the last terminal window
/// (the app quits), otherwise the ones that window shows.
#[cfg(feature = "tauri")]
fn work_ended_by_closing(app: &AppHandle, label: &str) -> running_work::WorkReport {
    let pty: State<'_, PtyManager> = app.state();
    if terminal_windows::closing_ends_app(terminal_windows::terminal_window_count(app)) {
        pty.work_report(None)
    } else {
        pty.work_report_owned_by(label)
    }
}

/// Sent to a terminal window when the user asked to quit Kai (macOS Cmd+Q, the app menu's
/// Quit) while terminal work is at risk. The page asks, then calls [`quit_app`] or leaves
/// everything running.
#[cfg(feature = "tauri")]
const QUIT_REQUESTED_EVENT: &str = "kai-quit-requested";

/// Id of Kai's own Quit item in the macOS app menu (see [`app_menu`]).
#[cfg(feature = "tauri")]
const QUIT_MENU_ID: &str = "kai-quit";

/// A request to quit the whole app (every window). Quits at once when no terminal work is at
/// risk; otherwise asks the page of the focused terminal window, the same way a window close
/// is asked (`close_requests.rs`): a page that does not answer cannot trap the app, but it
/// takes a second quit request from the user, never a timer, to end work that is at risk.
#[cfg(feature = "tauri")]
fn request_app_quit(app: &AppHandle) {
    let pty: State<'_, PtyManager> = app.state();
    if !pty.work_report(None).at_risk() {
        exit_now(app);
    }
    let requests: State<'_, close_requests::CloseRequests> = app.state();
    match requests.on_close_requested(close_requests::APP_QUIT_KEY) {
        close_requests::Decision::Allow => exit_now(app),
        close_requests::Decision::AlreadyAsking => {}
        close_requests::Decision::Ask(question) => {
            let focused = app
                .webview_windows()
                .into_values()
                .filter(|w| terminal_windows::is_terminal_label(w.label()))
                .find(|w| w.is_focused().unwrap_or(false));
            let Some(window) = focused.or_else(|| terminal_windows::primary_terminal_window(app))
            else {
                // No terminal window is left to ask in, so nothing is on screen to lose.
                exit_now(app);
            };
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
            let _ = app.emit_to(window.label(), QUIT_REQUESTED_EVENT, ());
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(close_requests::ANSWER_WAIT);
                let requests: State<'_, close_requests::CloseRequests> = app.state();
                // Unanswered: approve the user's next quit request; never quit from here.
                let _ = requests.approve_if_unanswered(close_requests::APP_QUIT_KEY, question);
            });
        }
    }
}

/// The page confirmed quitting Kai, agreeing to end the sessions in `acknowledged`. Quits,
/// unless more work is at risk now than that; then the page gets the new report and asks again.
#[cfg(feature = "tauri")]
#[tauri::command]
fn quit_app(
    app: AppHandle,
    pty: State<'_, PtyManager>,
    acknowledged: Vec<String>,
) -> Result<(), error::TerminalError> {
    match running_work::decide(pty.work_report(None), Some(&acknowledged)) {
        running_work::Verdict::Proceed => exit_now(&app),
        running_work::Verdict::Confirm(report) => Err(error::TerminalError::WorkAtRisk(report)),
    }
}

/// macOS: the menu Tauri installs by default, with its app submenu rebuilt so that Quit is
/// Kai's own item. The stock Quit calls AppKit's `terminate:`, which ends the process without
/// any event Kai could hold back, so Cmd+Q ended every running command unasked. The
/// replacement keeps the label and the Cmd+Q shortcut and goes through [`request_app_quit`].
///
/// Built on every OS (the menu API is cross-platform) so it is type-checked everywhere; only
/// macOS installs it, where the default menu's first submenu is the app submenu.
#[cfg(feature = "tauri")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn app_menu(app: &AppHandle) -> tauri::Result<tauri::menu::Menu<tauri::Wry>> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    let menu = Menu::default(app)?;
    let pkg = app.package_info();
    let config = app.config();
    let about = AboutMetadata {
        name: Some(pkg.name.clone()),
        version: Some(pkg.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };
    let quit = MenuItem::with_id(
        app,
        QUIT_MENU_ID,
        format!("Quit {}", pkg.name),
        true,
        Some("CmdOrCtrl+Q"),
    )?;
    let app_submenu = Submenu::with_items(
        app,
        pkg.name.clone(),
        true,
        &[
            &PredefinedMenuItem::about(app, None, Some(about))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    menu.remove_at(0)?;
    menu.prepend(&app_submenu)?;
    Ok(menu)
}

/// Sent to a terminal window whose close was requested by the system (Alt+F4, the taskbar, the
/// window menu); the page asks before ending running commands.
#[cfg(feature = "tauri")]
const CLOSE_REQUESTED_EVENT: &str = "kai-close-requested";

/// Label of the detached music picture-in-picture window.
#[cfg(feature = "tauri")]
const MUSIC_PIP_LABEL: &str = window_policy::MUSIC_PIP_LABEL;

/// Sent to every window once the picture-in-picture window is gone, however it
/// was closed (its own button, Alt+F4, or [`close_music_pip`]).
#[cfg(feature = "tauri")]
const MUSIC_PIP_CLOSED_EVENT: &str = "kai-pip:closed";

/// Label of the Shared Agent chat when it is popped out into its own window.
#[cfg(feature = "tauri")]
const SHARED_CHAT_LABEL: &str = window_policy::SHARED_CHAT_LABEL;

/// Sent to every window once the popped-out Shared Agent chat is gone.
#[cfg(feature = "tauri")]
const SHARED_CHAT_CLOSED_EVENT: &str = "kai-shared-chat:closed";

/// The Windows window configuration, the single place the WebView2 arguments are
/// written down (`app.windows[0].additionalBrowserArgs`).
#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
const WINDOWS_CONF: &str = include_str!("../tauri.windows.conf.json");

/// WebView2 browser arguments, read from `tauri.windows.conf.json`. Every window
/// in the app shares one WebView2 environment, and WebView2 refuses to create a
/// window whose arguments differ from the environment's, so the music window
/// takes them from the same file the main window is configured from instead of
/// keeping a copy. They are wry's defaults plus autoplay: the music window is a
/// fresh page nobody has clicked in yet, and without autoplay the YouTube embed
/// it loads (with sound) would be blocked and the song would stop.
#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
fn configured_browser_args() -> Option<String> {
    let conf: serde_json::Value = serde_json::from_str(WINDOWS_CONF).ok()?;
    let args = conf["app"]["windows"][0]["additionalBrowserArgs"].as_str()?;
    (!args.trim().is_empty()).then(|| args.to_string())
}

/// The WebView2 arguments every window of this process is built with, decided
/// once in `run` (see `browser_args_for`). Unset (tests): the configured ones.
#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
static WEBVIEW2_ARGS: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
fn webview2_browser_args() -> Option<String> {
    WEBVIEW2_ARGS
        .get()
        .cloned()
        .unwrap_or_else(configured_browser_args)
}

/// Identifier of the end-to-end build (src-tauri/tauri.e2e.conf.json).
#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
const E2E_IDENTIFIER: &str = "com.kai.terminal.e2e";

/// WebView2 arguments for an app with `identifier`. msedgedriver attaches by
/// putting `--remote-debugging-port=0` (and its other switches) in
/// `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS`, but WebView2 does not apply that
/// variable for an elevated process (a CI runner), so the browser never opens
/// its DevTools port and every session fails with "DevToolsActivePort file
/// doesn't exist". The end-to-end build therefore passes the driver's switches
/// itself. Only that build: the identifier is compiled in, so an environment
/// variable can never open a debugging port in the real app.
#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
fn browser_args_for(
    configured: Option<String>,
    identifier: &str,
    driver: Option<&str>,
) -> Option<String> {
    match driver {
        Some(extra) if identifier == E2E_IDENTIFIER && !extra.trim().is_empty() => Some(
            merge_browser_args(configured.as_deref().unwrap_or(""), extra),
        ),
        _ => configured,
    }
}

/// `base` followed by `extra`, each switch once, and every `--disable-features`
/// list folded into one (Chromium reads only one of them).
#[cfg(any(all(feature = "tauri", target_os = "windows"), test))]
fn merge_browser_args(base: &str, extra: &str) -> String {
    let mut disabled: Vec<&str> = Vec::new();
    let mut others: Vec<&str> = Vec::new();
    for arg in base.split_whitespace().chain(extra.split_whitespace()) {
        if let Some(list) = arg.strip_prefix("--disable-features=") {
            for feature in list.split(',').filter(|f| !f.is_empty()) {
                if !disabled.contains(&feature) {
                    disabled.push(feature);
                }
            }
        } else if !others.contains(&arg) {
            others.push(arg);
        }
    }
    let mut args = Vec::with_capacity(others.len() + 1);
    if !disabled.is_empty() {
        args.push(format!("--disable-features={}", disabled.join(",")));
    }
    args.extend(others.into_iter().map(str::to_string));
    args.join(" ")
}

/// Smallest size of the music window (logical pixels).
#[cfg(any(feature = "tauri", test))]
const MUSIC_PIP_MIN_SIZE: (f64, f64) = (240.0, 150.0);

/// Size to open the music window at: the saved `width`/`height` (logical
/// pixels) when both are usable, never below the minimum nor above `max`
/// (the primary monitor in logical pixels), otherwise 360x203.
#[cfg(any(feature = "tauri", test))]
fn music_pip_size(width: Option<f64>, height: Option<f64>, max: Option<(f64, f64)>) -> (f64, f64) {
    const DEFAULT: (f64, f64) = (360.0, 203.0); // 16:9 at 360 wide: the window is just the video
    let (min_w, min_h) = MUSIC_PIP_MIN_SIZE;
    match (width, height) {
        (Some(w), Some(h)) if w.is_finite() && h.is_finite() && w > 0.0 && h > 0.0 => {
            let (max_w, max_h) = max.unwrap_or((f64::MAX, f64::MAX));
            (w.min(max_w).max(min_w), h.min(max_h).max(min_h))
        }
        _ => DEFAULT,
    }
}

/// Opens the small always-on-top music window, or just raises it when it is
/// already open. It reopens where the user last dropped it (`x`/`y`, physical
/// pixels) when that spot is still on a connected monitor, otherwise at the
/// bottom-right of the primary monitor, and at its last size (`width`/`height`,
/// logical pixels). `async` because creating a window from a synchronous
/// command can deadlock on Windows.
#[cfg(feature = "tauri")]
#[tauri::command]
async fn open_music_pip(
    app_handle: AppHandle,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    if let Some(window) = app_handle.get_webview_window(MUSIC_PIP_LABEL) {
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let primary = app_handle.primary_monitor().ok().flatten();
    let max = primary.as_ref().map(|m| {
        let scale = m.scale_factor();
        (
            m.size().width as f64 / scale,
            m.size().height as f64 / scale,
        )
    });
    let (width, height) = music_pip_size(width, height, max);
    let builder = tauri::WebviewWindowBuilder::new(
        &app_handle,
        MUSIC_PIP_LABEL,
        // Same bundle as the main window; `main.tsx` picks the player view.
        tauri::WebviewUrl::App("index.html?pip=music".into()),
    )
    .title("Kai Music")
    .inner_size(width, height)
    .min_inner_size(MUSIC_PIP_MIN_SIZE.0, MUSIC_PIP_MIN_SIZE.1)
    .decorations(false)
    .always_on_top(true)
    .resizable(true)
    // Shown once it is in place, so it never flashes at a default spot.
    .visible(false)
    .focused(true);
    // A see-through window lets the player's Dim Opacity show the desktop
    // behind the video. On macOS this needs Tauri's `macos-private-api`
    // feature (enabled in Cargo.toml and `tauri.macos.conf.json`).
    let builder = builder
        .transparent(true)
        .background_color(tauri::window::Color(0, 0, 0, 0));
    #[cfg(target_os = "windows")]
    let builder = match webview2_browser_args() {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let window = builder.build().map_err(|e| e.to_string())?;

    let saved = match (x, y) {
        (Some(x), Some(y)) if x.is_finite() && y.is_finite() => Some((x as i32, y as i32)),
        _ => None,
    };
    // A saved spot counts only while its title strip is on some monitor (one
    // may have been unplugged since).
    let on_screen = |(px, py): (i32, i32)| {
        app_handle.available_monitors().is_ok_and(|monitors| {
            monitors.iter().any(|m| {
                let (mx, my) = (m.position().x, m.position().y);
                let (mw, mh) = (m.size().width as i32, m.size().height as i32);
                let (cx, cy) = (px + 40, py + 16);
                cx >= mx && cx < mx + mw && cy >= my && cy < my + mh
            })
        })
    };
    let position = saved.filter(|p| on_screen(*p)).or_else(|| {
        let monitor = primary.as_ref()?;
        let scale = monitor.scale_factor();
        let w = (width * scale) as i32;
        let h = (height * scale) as i32;
        let x = monitor.position().x + monitor.size().width as i32 - w - (24.0 * scale) as i32;
        let y = monitor.position().y + monitor.size().height as i32 - h - (64.0 * scale) as i32;
        Some((x, y))
    });
    if let Some((x, y)) = position {
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
    let _ = window.show();
    let _ = window.set_focus();
    Ok(())
}

/// Opens the Shared Agent chat in its own window, or raises it when it is
/// already open. A normal, resizable window with the system title bar.
#[cfg(feature = "tauri")]
#[tauri::command]
async fn open_shared_chat_window(app_handle: AppHandle) -> Result<(), String> {
    if let Some(window) = app_handle.get_webview_window(SHARED_CHAT_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        return Ok(());
    }
    let builder = tauri::WebviewWindowBuilder::new(
        &app_handle,
        SHARED_CHAT_LABEL,
        // Same bundle as the main window; `main.tsx` picks the chat view.
        tauri::WebviewUrl::App("index.html?window=shared-chat".into()),
    )
    .title("Kai · Shared Agent chat")
    .inner_size(460.0, 640.0)
    .min_inner_size(340.0, 360.0)
    .resizable(true)
    .focused(true);
    #[cfg(target_os = "windows")]
    let builder = match webview2_browser_args() {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    builder.build().map_err(|e| e.to_string())?;
    Ok(())
}

/// Closes the popped-out Shared Agent chat (a no-op when it is not open).
#[cfg(feature = "tauri")]
#[tauri::command]
async fn close_shared_chat_window(app_handle: AppHandle) {
    if let Some(window) = app_handle.get_webview_window(SHARED_CHAT_LABEL) {
        let _ = window.destroy();
    }
}

/// Relays one music-player event between the player (in a terminal window) and the music
/// window. It replaces the global `emit` the two used, which let the music window send ANY
/// event to every window (SEC2-08): only the player's own events go through, each in its
/// own direction (`window_policy::music_pip_route`), from the caller's real label.
#[cfg(feature = "tauri")]
#[tauri::command]
fn music_pip_event(
    window: tauri::WebviewWindow,
    event: String,
    payload: Option<serde_json::Value>,
) -> Result<(), String> {
    let route = window_policy::music_pip_route(window.label(), &event)?;
    let payload = payload.unwrap_or(serde_json::Value::Null);
    if payload.to_string().len() > window_policy::MAX_PIP_PAYLOAD_BYTES {
        return Err("The music player event is too large.".to_string());
    }
    let app = window.app_handle();
    match route {
        window_policy::PipRoute::ToTerminalWindows => {
            terminal_windows::emit_to_terminal_windows(app, &event, payload);
        }
        window_policy::PipRoute::ToMusicWindow => {
            if app.get_webview_window(MUSIC_PIP_LABEL).is_some() {
                let _ = app.emit_to(MUSIC_PIP_LABEL, &event, payload);
            }
        }
    }
    Ok(())
}

/// URL of the local page that hosts the YouTube embed where the app's own
/// origin cannot control it (macOS / Linux; see `music_relay.rs`).
#[cfg(feature = "tauri")]
#[tauri::command]
fn music_relay_url() -> Result<String, String> {
    music_relay::relay_url()
}

/// Closes the music window (a no-op when it is not open) and, when asked,
/// brings the main window back to the front.
#[cfg(feature = "tauri")]
#[tauri::command]
async fn close_music_pip(app_handle: AppHandle, focus_main: bool) {
    if let Some(window) = app_handle.get_webview_window(MUSIC_PIP_LABEL) {
        let _ = window.destroy();
    }
    if focus_main {
        if let Some(main) = terminal_windows::primary_terminal_window(&app_handle) {
            let _ = main.unminimize();
            let _ = main.show();
            let _ = main.set_focus();
        }
    }
}

/// Reports where the page draws its maximize button (CSS pixels, relative to
/// the window's client area; `None` clears it) so Windows 11 can show its
/// snap-layouts popup there. Returns whether the native hit test is active;
/// when it is, the button's hover / pressed look arrives as
/// `kai-maximize-button-state` events and a click maximizes natively.
#[cfg(feature = "tauri")]
#[tauri::command]
fn set_maximize_button_rect(
    window: tauri::WebviewWindow,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> bool {
    #[cfg(windows)]
    {
        let rect = snap_layouts::ButtonRect::from_css(
            x,
            y,
            width,
            height,
            window.scale_factor().unwrap_or(1.0),
        );
        let Ok(hwnd) = window.hwnd() else {
            return false;
        };
        let target = window.clone();
        snap_layouts::set_maximize_button_rect(hwnd.0 as isize, rect, move |state| {
            // Only the window that owns the overlay hears its button's state.
            let _ = target.emit_to(target.label(), "kai-maximize-button-state", state.as_str());
        })
    }
    #[cfg(not(windows))]
    {
        let _ = (window, x, y, width, height);
        false
    }
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn open_external_url_cmd(url: String) -> Result<(), error::TerminalError> {
    shell::open_external_url(&url)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn search_youtube_video_cmd(query: String) -> Result<String, error::TerminalError> {
    shell::search_youtube_video(&query).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn search_youtube_videos_cmd(
    query: String,
    limit: Option<usize>,
) -> Result<Vec<shell::YouTubeVideoItem>, error::TerminalError> {
    shell::search_youtube_videos(&query, limit.unwrap_or(8)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn fetch_youtube_playlist_cmd(
    playlist_id: String,
    limit: Option<usize>,
    video_id: Option<String>,
) -> Result<Vec<shell::YouTubeVideoItem>, error::TerminalError> {
    shell::fetch_youtube_playlist(&playlist_id, limit.unwrap_or(24), video_id.as_deref()).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_available_shells() -> Result<Vec<ShellProfile>, String> {
    blocking::run(detect_available_shells).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_ai_cli_status() -> Result<Vec<AiCliStatus>, String> {
    blocking::run(detect_ai_clis).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_ai_cli_details() -> Result<Vec<AiCliDetails>, String> {
    blocking::run(detect_ai_cli_details).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn check_ai_cli_path(id: String, custom_path: String) -> Result<AiCliDetails, String> {
    blocking::run_flat(move || check_custom_ai_cli_path(&id, &custom_path)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_kai_cli_launch_cmd() -> Result<Vec<String>, String> {
    get_kai_cli_launch()
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn setup_agent_mcp_cmd(
    id: String,
    // There is deliberately no `launcher` argument: the command an agent is told to run is
    // resolved here, from the installed CLI. A launcher supplied by the webview would let a
    // compromised page persist an arbitrary command into `~/.claude.json` and friends (SEC-08).
    // The webview and this backend ship in one binary, so no older frontend sends one.
    project_arg: String,
    force: bool,
    project_dir: Option<String>,
) -> Result<AgentSetupResult, String> {
    blocking::run_flat(move || {
        let launcher = get_kai_cli_launch()?;
        setup_agent_mcp(&id, launcher, &project_arg, force, project_dir)
    })
    .await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_agent_setup_snippet_cmd(id: String, project_arg: String) -> Result<String, String> {
    ai_cli::agent_setup_snippet(&id, &project_arg)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn run_integration_rpc_cmd(
    app_handle: AppHandle,
    window: tauri::WebviewWindow,
    request_json: String,
) -> Result<String, String> {
    // The sign-in link goes back to the window whose Integrations tab asked for it.
    let asker = window.label().to_string();
    // A browser sign-in waits for minutes: it must not hold an async worker (see `blocking`).
    blocking::run_flat(move || {
        let emitter = app_handle.clone();
        let sink: integrations::SignInUrlSink = Box::new(move |url| {
            let _ = emitter.emit_to(asker.as_str(), "kai-integration:signin-url", url);
        });
        let bundled = bundled_cli(&app_handle);
        integrations::run_integration_rpc_with(&request_json, bundled.as_ref(), Some(sink))
    })
    .await
}

/// The Kai CLI shipped in the app's resources, with the Node runtime to run it; `None` in a dev
/// build without it (callers then use the `kai` found on PATH).
#[cfg(feature = "tauri")]
fn bundled_cli(app: &AppHandle) -> Option<integrations::BundledCli> {
    app.path()
        .resource_dir()
        .ok()
        .and_then(|dir| kai_cli::find_bundled_cli(&dir))
        .zip(kai_cli::find_node_exe())
        .map(|(script, node)| integrations::BundledCli { node, script })
}

/// Stops a browser sign-in that is waiting in the Integrations tab.
#[cfg(feature = "tauri")]
#[tauri::command]
fn cancel_integration_sign_in_cmd() -> bool {
    integrations::cancel_browser_sign_in()
}

/// One request to the Shared Agent service (started on first use). Answers come
/// back here; events the service pushes (chat text, joined-PC changes) reach the
/// window as `kai-shared-agent:event`.
///
/// The popped-out chat window may send only its chat operations; sharing this PC, invites,
/// the firewall and the rest stay with the terminal windows (`window_policy`, SEC2-08).
#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn shared_agent_request_cmd(
    app_handle: AppHandle,
    window: tauri::WebviewWindow,
    request_json: String,
) -> Result<String, String> {
    window_policy::shared_agent_op_allowed(window.label(), &request_json)?;
    // Waits for the service's answer (up to 45 s): off the async workers (see `blocking`).
    blocking::run_flat(move || {
        let service: State<'_, shared_agent::SharedAgentService> = app_handle.state();
        let emitter = app_handle.clone();
        let sink: shared_agent::EventSink = Arc::new(move |line| {
            // The popped-out chat window, when open, needs the chat text too.
            terminal_windows::emit_to_terminal_windows(
                &emitter,
                "kai-shared-agent:event",
                line.clone(),
            );
            if emitter.get_webview_window(SHARED_CHAT_LABEL).is_some() {
                let _ = emitter.emit_to(SHARED_CHAT_LABEL, "kai-shared-agent:event", line);
            }
        });
        let bundled = bundled_cli(&app_handle);
        service.request(&request_json, bundled.as_ref(), sink)
    })
    .await
}

/// Stops the Shared Agent service (sharing ends, every run is stopped).
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn shared_agent_stop_cmd(service: State<'_, shared_agent::SharedAgentService>) -> bool {
    service.stop()
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_git_info_cmd(cwd: String) -> Result<GitInfo, String> {
    blocking::run(move || get_git_info(&cwd)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn run_git_action_cmd(cwd: String, action: String) -> Result<String, String> {
    blocking::run_flat(move || run_git_action(&cwd, &action)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_git_changes_cmd(cwd: String) -> Result<GitChangesSummary, String> {
    blocking::run_flat(move || get_git_changes(&cwd)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_git_diff_cmd(
    cwd: String,
    path: Option<String>,
    staged: bool,
) -> Result<String, String> {
    blocking::run_flat(move || get_git_diff(&cwd, path.as_deref(), staged)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn stage_git_file_cmd(cwd: String, path: String) -> Result<String, String> {
    blocking::run_flat(move || stage_git_file(&cwd, &path)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn unstage_git_file_cmd(cwd: String, path: String) -> Result<String, String> {
    blocking::run_flat(move || unstage_git_file(&cwd, &path)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn discard_git_file_cmd(cwd: String, path: String) -> Result<String, String> {
    blocking::run_flat(move || discard_git_file(&cwd, &path)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_project_intelligence_cmd(
    cwd: String,
) -> Result<intelligence::ProjectIntelligenceSummary, String> {
    blocking::run(move || intelligence::get_project_intelligence(&cwd)).await
}

/// Single source of truth for Code Mode: `kai code <path>` sets it,
/// `kai stop code` clears it. Never defaults to code, never falls back
/// to recent history. Works in dev and release builds (release WebViews
/// use a different localStorage file, so the CLI's state file + launch
/// env are authoritative — not a SQLite localStorage hack).
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_active_project_cmd() -> active_project::ActiveProject {
    active_project::get_active_project()
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn clear_active_project_cmd() {
    active_project::clear_active_project();
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn open_project_in_editor(
    editor_path: Option<String>,
    cwd: String,
) -> Result<String, error::TerminalError> {
    blocking::run_terminal(move || open_in_editor(editor_path.as_deref(), &cwd)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn clipboard_text_begin_cmd() -> Result<clipboard::ClipboardSession, error::TerminalError> {
    blocking::run_terminal(clipboard::clipboard_text_begin).await
}

/// Next piece of the clipboard text held for session `id` (see `clipboard.rs`).
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn clipboard_text_chunk_cmd(
    id: u64,
    offset: usize,
    max: usize,
) -> Result<clipboard::ClipboardChunk, error::TerminalError> {
    clipboard::clipboard_text_chunk(id, offset, max)
}

/// Release the clipboard text held for session `id`.
#[cfg(feature = "tauri")]
#[tauri::command]
fn clipboard_text_end_cmd(id: u64) {
    clipboard::clipboard_text_end(id);
}

/// Paths of files on the clipboard, or of a PNG saved from a copied image.
#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn read_clipboard_attachments_cmd() -> Result<Vec<String>, error::TerminalError> {
    blocking::run_terminal(clipboard::read_clipboard_attachments).await
}

/// Open a Ctrl+clicked terminal link (any http/https site) in the browser.
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn open_terminal_link_cmd(url: String) -> Result<(), error::TerminalError> {
    shell::open_terminal_link(&url)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn list_system_fonts_cmd() -> Result<Vec<String>, String> {
    blocking::run(fonts::list_system_fonts).await
}

/// The music player asks for call detection only while it needs it (playing, or paused
/// by a call and waiting for it to end); otherwise no process is started for it.
#[cfg(feature = "tauri")]
#[tauri::command]
fn call_watch_set_enabled(enabled: bool) {
    call_watch::call_watch_gate().set_enabled(enabled);
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn is_call_active_cmd() -> Result<bool, String> {
    blocking::run(call_watch::is_call_active).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn detect_installed_editors_cmd() -> Result<Vec<EditorInfo>, String> {
    blocking::run(detect_installed_editors).await
}

/// What a clean machine still needs (Git, Node.js and npm, the AI CLIs) and the
/// command that installs each with this machine's package manager. `refresh`
/// first picks up tools installed since Kai started (the Re-check button).
#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn check_dependencies_cmd(refresh: bool) -> Result<dependencies::DependencyReport, String> {
    blocking::run(move || dependencies::check_dependencies(refresh)).await
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
async fn get_diagnostics(app_handle: AppHandle) -> Result<diagnostics::DiagnosticsReport, String> {
    blocking::run(move || {
        let state: State<'_, PtyManager> = app_handle.state();
        let sessions = state.list_sessions();
        let shells = detect_available_shells();
        let ai_clis: Vec<AiCliSummary> = detect_ai_cli_details()
            .into_iter()
            .map(|d| AiCliSummary {
                id: d.id,
                available: d.available,
                version: d.version,
            })
            .collect();
        build_diagnostics(shells.len(), sessions.len(), ai_clis)
    })
    .await
}

#[cfg(feature = "tauri")]
// PTY and file/registry commands run off the main thread (`async`): Tauri runs
// plain sync commands ON the UI thread, so every keystroke write, resize and
// shell spawn (ConPTY creation takes 50-200 ms) blocked painting and input.
// Per-terminal ordering is kept by the frontend: writes are awaited in a
// queue and resizes go through a latest-wins serializer.
#[tauri::command(async)]
fn create_pty(
    app_handle: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, PtyManager>,
    options: PtyCreateOptions,
    spawn_token: Option<String>,
) -> Result<PtySessionInfo, error::TerminalError> {
    // Events go to the window that created the session, and follow it if its tab
    // is moved to another window (`PtyManager::set_owner`), never to every window.
    let emitter = Arc::new(pty::TauriEventEmitter {
        app_handle,
        routes: state.routes(),
        default_owner: window.label().to_string(),
    });
    // Owned by this window from the moment it exists: closing the window ends it, also when
    // the window closes while the shell is still starting (R3). `spawn_token` lets a page that
    // reloads before it learns the id find this shell again (P3-N1).
    state.create_pty_for(emitter, options, window.label(), spawn_token)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn write_to_pty(
    state: State<'_, PtyManager>,
    id: String,
    data: String,
) -> Result<(), error::TerminalError> {
    state.write_to_pty(&id, &data)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn resize_pty(
    state: State<'_, PtyManager>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), error::TerminalError> {
    state.resize_pty(&id, cols, rows)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn close_pty(state: State<'_, PtyManager>, id: String) -> Result<(), error::TerminalError> {
    state.close_pty(&id)
}

/// The frontend has handed `bytes` of session `id`'s output to the terminal
/// emulator: frees credit so a flooding program can keep writing (flow control).
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn pty_ack(state: State<'_, PtyManager>, id: String, bytes: u64) {
    state.ack_output(&id, bytes);
}

/// The sessions this window's previous page showed, when its page was reloaded (REL2-04).
/// Handed over once: the reloaded page attaches to each (`pty_handoff_finish`) instead of
/// starting new shells next to the old ones.
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn pty_reattach_take(
    window: tauri::WebviewWindow,
    state: State<'_, PtyManager>,
) -> Vec<pty::DetachedSession> {
    state.take_detached(window.label())
}

/// A page started loading in a terminal window. Its first load is the window starting; a
/// later one is a reload, whose running shells are kept for the new page (REL2-04).
#[cfg(feature = "tauri")]
fn on_terminal_page_load<R: tauri::Runtime>(app: &tauri::AppHandle<R>, label: &str) {
    if !terminal_windows::is_terminal_label(label) {
        return;
    }
    if app.state::<terminal_windows::PageLoads>().started(label) {
        let detached = app.state::<PtyManager>().detach_for_reload(label);
        // A close or quit question the old page was asking is gone with it.
        app.state::<close_requests::CloseRequests>().forget(label);
        if detached > 0 {
            eprintln!("kai: window {label} reloaded; {detached} terminal session(s) kept for it");
        }
    }
}

/// What the live sessions among `ids` (every session, in every window, when `ids` is omitted)
/// are doing: the running-work policy's input (`running_work.rs`). Backs the confirmation
/// before a close, a shell switch, an update and a quit.
#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn pty_work_report(
    state: State<'_, PtyManager>,
    ids: Option<Vec<String>>,
) -> running_work::WorkReport {
    state.work_report(ids.as_deref())
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_autostart_enabled() -> bool {
    autostart::is_autostart_enabled()
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn set_autostart_enabled(enabled: bool) -> Result<(), error::TerminalError> {
    autostart::set_autostart_enabled(enabled)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_session_info(state: State<'_, PtyManager>, id: String) -> Option<PtySessionInfo> {
    state.get_session_info(&id)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_pty_cwd(state: State<'_, PtyManager>, id: String) -> Option<String> {
    state.get_session_cwd(&id)
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn get_system_terminal_config() -> shell::SystemTerminalConfig {
    shell::detect_system_terminal_config()
}

#[cfg(feature = "tauri")]
#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[cfg(feature = "tauri")]
#[tauri::command(async)]
fn list_sessions(state: State<'_, PtyManager>) -> Vec<PtySessionInfo> {
    state.list_sessions()
}

/// Names this process for the Windows taskbar with the bundle identifier, the
/// same ID the installer puts on Kai's Start menu and desktop shortcuts.
/// Without it Windows guesses from how Kai was started, and windows opened
/// later can end up on their own taskbar button instead of in Kai's group
/// (or apart from the pinned icon). Must run before the first window exists.
#[cfg(all(feature = "tauri", target_os = "windows"))]
fn set_taskbar_identity(identifier: &str) {
    use windows_sys::Win32::UI::Shell::SetCurrentProcessExplicitAppUserModelID;
    let wide: Vec<u16> = identifier
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: `wide` is a NUL-terminated UTF-16 string that outlives the call.
    let hr = unsafe { SetCurrentProcessExplicitAppUserModelID(wide.as_ptr()) };
    if hr < 0 {
        eprintln!("kai: could not set the taskbar identity (HRESULT {hr:#x})");
    }
}

#[cfg(feature = "tauri")]
pub fn run() {
    // A menu/Dock launch has a short PATH; take the login shell's so `az`,
    // `node` and `git` are found as in a terminal. Before any other thread starts.
    #[cfg(unix)]
    login_path::apply_login_shell_path();

    let pty_manager = PtyManager::new();

    // Warm the Windows build-number cache off the UI thread so the first
    // PTY spawn never blocks on `reg`/`cmd` probes (startup stall fix).
    #[cfg(target_os = "windows")]
    crate::shell::warm_host_pty_cache();

    #[allow(unused_mut)] // only Windows changes the context
    let mut context = tauri::generate_context!();
    // One set of WebView2 arguments for the config's windows and the ones made
    // in code (WebView2 refuses a window whose arguments differ).
    #[cfg(target_os = "windows")]
    {
        let driver = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").ok();
        let args = browser_args_for(
            configured_browser_args(),
            &context.config().identifier,
            driver.as_deref(),
        );
        for window in context.config_mut().app.windows.iter_mut() {
            window.additional_browser_args = args.clone();
        }
        let _ = WEBVIEW2_ARGS.set(args);
        // Every window (terminal windows, the chat, music) shares one taskbar
        // button with a preview per window on hover, like a browser's windows.
        set_taskbar_identity(&context.config().identifier);
    }

    let builder = tauri::Builder::default()
        // Every window loads only the app's own page (S7; `window_policy::navigation_allowed`).
        .plugin(window_policy::navigation_guard())
        .manage(pty_manager)
        .manage(terminal_windows::WindowSeeds::default())
        .manage(terminal_windows::IncomingTabs::default())
        .manage(close_requests::CloseRequests::default())
        .manage(running_work::Lifecycle::default())
        .manage(terminal_windows::PageLoads::default())
        .manage(shared_agent::SharedAgentService::default())
        .on_page_load(|webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                on_terminal_page_load(webview.app_handle(), webview.label());
            }
        })
        .on_menu_event(|app, event| {
            if event.id() == QUIT_MENU_ID {
                request_app_quit(app);
            }
        });
    // macOS: Cmd+Q asks before ending running commands (see `app_menu`). The other platforms
    // have no app menu: quitting there is closing the last window, which `CloseRequested` asks
    // about.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_menu);
    builder
        // Single-instance enforcement (Windows / Linux / macOS): a second
        // launch never starts a second process (no duplicate "ghost" app).
        // The plugin routes it here in the FIRST (already running) process.
        // A `kai <path>` / `kai code` launch focuses a terminal window and
        // forwards the path via `kai-open-project` (the frontend re-syncs Code
        // Mode from the state file the CLI already wrote). A plain launch of
        // the app (Start menu, taskbar, desktop icon, sign-in autostart) only
        // brings the running window back to the front: it never opens another
        // terminal window (more windows come from the in-app "New Window").
        // The second process exits either way. The Node `isKaiAppRunning()` fast-path avoids the
        // spawn in the common case; this is the authoritative cross-OS
        // guarantee that closes the check-then-launch race (two rapid
        // `kai code .` calls) and the process-name false-negative
        // (AppImage/snap/renamed binaries, localized `tasklist`, truncated
        // `comm`).
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if let Some(window) = terminal_windows::primary_terminal_window(app) {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                if let Some(path) = crate::cli_guard::gui_path_from_args(&args) {
                    let _ = app.emit_to(
                        window.label(),
                        "kai-open-project",
                        serde_json::json!({ "path": path }),
                    );
                } else {
                    // Still wake the frontend so it re-syncs Code Mode state
                    // (covers `kai code` written externally).
                    let _ = app.emit_to(window.label(), "kai-open-project", serde_json::json!({}));
                }
            } else {
                // If there is no main window (e.g. stale/zombie process), terminate
                // so the new instance can start cleanly.
                std::process::exit(0);
            }
        }))
        .setup(|app| {
            // Release builds carry their own Node.js for the bundled CLI; use it
            // before anything looks for `node` (cheap: a few `stat` calls).
            if let Ok(resource_dir) = app.path().resource_dir() {
                kai_cli::register_bundled_node(&resource_dir);
            }
            call_watch::spawn_call_watcher(app.handle().clone());
            // First-run repair: installer-only users have no `kai` on PATH.
            // Off the UI thread so a slow PowerShell cold start can never
            // stall the first PTY spawn ("Not Responding on launch").
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let resource_dir = handle.path().resource_dir().ok();
                let _ = kai_cli::ensure_kai_cli(resource_dir);
                // List "Kai Terminal" in VS Code / Cursor / … terminal dropdowns
                // (once per editor; a deleted entry stays deleted).
                let _ = editor_terminal::ensure_editor_terminal_profiles();
                // Sweep leftover update installers (>24h old) off the UI
                // thread: a Windows file lock can block the immediate
                // post-install delete, so the next start finishes the job.
                let _ = crate::updater::cleanup_stale_update_downloads(24 * 60 * 60);
                // Keep the sign-in entry early and pointing at this app:
                // old Windows `Run` installs move to the logon task, and
                // Linux/macOS entries with a stale path are rewritten.
                autostart::refresh_autostart();
            });
            Ok(())
        })
        .on_window_event(|window, event| match event {
            // Closing the LAST terminal window ends the app; closing the music
            // picture-in-picture window, or one of several terminal windows,
            // leaves the rest running.
            tauri::WindowEvent::CloseRequested { api, .. }
                if terminal_windows::is_terminal_label(window.label()) =>
            {
                let requests: State<'_, close_requests::CloseRequests> =
                    window.app_handle().state();
                match requests.on_close_requested(window.label()) {
                    close_requests::Decision::Ask(question) => {
                        // Hold the close back and let the page ask before it ends running
                        // commands. If the page cannot answer, the close goes ahead.
                        api.prevent_close();
                        let _ = window.emit_to(window.label(), CLOSE_REQUESTED_EVENT, ());
                        let waiting = window.clone();
                        std::thread::spawn(move || {
                            std::thread::sleep(close_requests::ANSWER_WAIT);
                            let requests: State<'_, close_requests::CloseRequests> =
                                waiting.app_handle().state();
                            // Unanswered: close on the user's behalf only when that ends no
                            // work. Otherwise the close is approved and the user's next close
                            // request goes through: pressing close again is the confirmation
                            // a page that cannot answer cannot ask for (REL2-03).
                            if requests.approve_if_unanswered(waiting.label(), question)
                                && !work_ended_by_closing(waiting.app_handle(), waiting.label())
                                    .at_risk()
                            {
                                let _ = waiting.close();
                            }
                        });
                    }
                    close_requests::Decision::AlreadyAsking => api.prevent_close(),
                    close_requests::Decision::Allow => {
                        let open = terminal_windows::terminal_window_count(window.app_handle());
                        if terminal_windows::closing_ends_app(open) {
                            // Hide at once, reap PTY children within a time limit, then exit.
                            exit_now(window.app_handle());
                        }
                        // Otherwise the window just closes; `Destroyed` ends its shells.
                    }
                }
            }
            // A closed terminal window takes its shells with it. React cleanup is
            // not guaranteed once a webview is torn down, so the backend does it,
            // off the event thread (closing a Windows pseudo-console can block).
            tauri::WindowEvent::Destroyed
                if terminal_windows::is_terminal_label(window.label()) =>
            {
                let app = window.app_handle().clone();
                let label = window.label().to_string();
                std::thread::spawn(move || {
                    app.state::<close_requests::CloseRequests>().forget(&label);
                    app.state::<terminal_windows::WindowSeeds>().discard(&label);
                    app.state::<terminal_windows::IncomingTabs>()
                        .discard(&label);
                    app.state::<terminal_windows::PageLoads>().forget(&label);
                    let pty: State<'_, PtyManager> = app.state();
                    pty.close_sessions_owned_by(&label);
                    pty.forget_detached(&label);
                });
            }
            tauri::WindowEvent::Destroyed if window.label() == MUSIC_PIP_LABEL => {
                let _ = window.app_handle().emit(MUSIC_PIP_CLOSED_EVENT, ());
            }
            tauri::WindowEvent::Destroyed if window.label() == SHARED_CHAT_LABEL => {
                let _ = window.app_handle().emit(SHARED_CHAT_CLOSED_EVENT, ());
            }
            _ => {}
        })
        .invoke_handler(tauri::generate_handler![
            close_app_window,
            close_request_ack,
            set_maximize_button_rect,
            open_music_pip,
            close_music_pip,
            open_shared_chat_window,
            close_shared_chat_window,
            music_relay_url,
            music_pip_event,
            get_available_shells,
            get_ai_cli_status,
            get_ai_cli_details,
            check_ai_cli_path,
            get_kai_cli_launch_cmd,
            setup_agent_mcp_cmd,
            get_agent_setup_snippet_cmd,
            run_integration_rpc_cmd,
            cancel_integration_sign_in_cmd,
            shared_agent_request_cmd,
            shared_agent_stop_cmd,
            get_git_info_cmd,
            run_git_action_cmd,
            get_git_changes_cmd,
            get_git_diff_cmd,
            stage_git_file_cmd,
            unstage_git_file_cmd,
            discard_git_file_cmd,
            open_project_in_editor,
            detect_installed_editors_cmd,
            is_call_active_cmd,
            clipboard_text_begin_cmd,
            clipboard_text_chunk_cmd,
            clipboard_text_end_cmd,
            read_clipboard_attachments_cmd,
            open_terminal_link_cmd,
            list_system_fonts_cmd,
            open_external_url_cmd,
            search_youtube_video_cmd,
            search_youtube_videos_cmd,
            fetch_youtube_playlist_cmd,
            get_diagnostics,
            check_dependencies_cmd,
            terminal_windows::open_terminal_window,
            terminal_windows::take_window_seed,
            terminal_windows::terminal_window_at,
            terminal_windows::send_tab_to_window,
            terminal_windows::take_incoming_tabs,
            terminal_windows::merge_terminal_windows,
            terminal_windows::pty_handoff_begin,
            terminal_windows::pty_handoff_finish,
            create_pty,
            write_to_pty,
            resize_pty,
            close_pty,
            get_pty_cwd,
            pty_work_report,
            pty_reattach_take,
            quit_app,
            pty_ack,
            call_watch_set_enabled,
            get_system_terminal_config,
            get_app_version,
            get_autostart_enabled,
            set_autostart_enabled,
            get_session_info,
            list_sessions,
            get_project_intelligence_cmd,
            get_active_project_cmd,
            clear_active_project_cmd,
            kai_cli::get_kai_cli_status_cmd,
            kai_cli::ensure_kai_cli_cmd,
            updater::download_update_asset_cmd,
            updater::launch_update_installer_cmd,
            updater::get_update_install_hint_cmd,
            updater::get_update_arch_cmd
        ])
        .build(context)
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                // Same bounded shutdown as closing the window.
                exit_now(app_handle);
            }
        });
}

#[cfg(test)]
mod music_pip_size_tests {
    use super::music_pip_size;

    #[test]
    fn defaults_when_nothing_saved() {
        assert_eq!(music_pip_size(None, None, None), (360.0, 203.0));
        assert_eq!(music_pip_size(Some(500.0), None, None), (360.0, 203.0));
        assert_eq!(
            music_pip_size(Some(f64::NAN), Some(300.0), None),
            (360.0, 203.0)
        );
    }

    #[test]
    fn keeps_a_saved_size() {
        assert_eq!(
            music_pip_size(Some(480.0), Some(270.0), Some((1920.0, 1080.0))),
            (480.0, 270.0)
        );
    }

    #[test]
    fn clamps_to_minimum_and_monitor() {
        assert_eq!(
            music_pip_size(Some(100.0), Some(80.0), None),
            (240.0, 150.0)
        );
        assert_eq!(
            music_pip_size(Some(4000.0), Some(3000.0), Some((1920.0, 1080.0))),
            (1920.0, 1080.0)
        );
    }
}

#[cfg(test)]
mod webview2_args_tests {
    use super::{browser_args_for, merge_browser_args, webview2_browser_args, E2E_IDENTIFIER};

    #[test]
    fn come_from_the_windows_config_with_autoplay_allowed() {
        let args =
            webview2_browser_args().expect("tauri.windows.conf.json sets additionalBrowserArgs");
        assert!(args.contains("--autoplay-policy=no-user-gesture-required"));
    }

    #[test]
    fn the_e2e_identifier_matches_the_e2e_config() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.e2e.conf.json")).unwrap();
        assert_eq!(conf["identifier"], E2E_IDENTIFIER);
    }

    const DRIVER: &str = "--disable-features=IgnoreDuplicateNavs,Prewarm --enable-automation \
                          --remote-debugging-port=0 --test-type=webdriver";

    #[test]
    fn the_e2e_build_takes_the_drivers_switches() {
        let args = browser_args_for(
            Some("--disable-features=AppFeature --autoplay-policy=no-user-gesture-required".into()),
            E2E_IDENTIFIER,
            Some(DRIVER),
        )
        .unwrap();
        assert_eq!(
            args,
            "--disable-features=AppFeature,IgnoreDuplicateNavs,Prewarm \
             --autoplay-policy=no-user-gesture-required --enable-automation \
             --remote-debugging-port=0 --test-type=webdriver"
        );
    }

    #[test]
    fn the_real_app_ignores_the_variable() {
        let configured = Some("--autoplay-policy=no-user-gesture-required".to_string());
        assert_eq!(
            browser_args_for(configured.clone(), "com.kai.terminal", Some(DRIVER)),
            configured
        );
        assert_eq!(
            browser_args_for(configured.clone(), E2E_IDENTIFIER, None),
            configured
        );
    }

    #[test]
    fn merging_keeps_each_switch_once() {
        assert_eq!(
            merge_browser_args(
                "--a --disable-features=X,Y",
                "--a --b --disable-features=Y,Z"
            ),
            "--disable-features=X,Y,Z --a --b"
        );
    }
}
