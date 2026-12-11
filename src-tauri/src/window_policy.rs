//! Which window may do what, decided in the backend (SEC2-08).
//!
//! Tauri's ACL (`capabilities/*.json`) decides which COMMANDS a window may call, by its
//! label. Some commands carry an operation inside their arguments, and a window that may
//! call the command must not be able to ask for every operation:
//!
//! - `shared_agent_request_cmd` carries a Shared Agent request (`{"op": ...}`). The
//!   popped-out chat window needs a handful of chat operations; starting to share this PC,
//!   opening the firewall, creating invites or picking a remote PC for the terminal belong to
//!   the terminal windows. [`shared_agent_op_allowed`] enforces that.
//! - `music_pip_event` replaces the global `emit` the music window used: a window that may
//!   emit any event can forge `pty-output`, `kai-open-project`, `kai-merge-into` or a sign-in
//!   link for the terminal windows. Only the music player's own events are relayed, each in
//!   the direction it travels ([`music_pip_route`]).
//!
//! The label checked is the calling webview's own label as Tauri reports it, never a value
//! from the request, so a page cannot claim to be another window.

use crate::terminal_windows::is_terminal_label;

/// Label of the detached music picture-in-picture window.
pub const MUSIC_PIP_LABEL: &str = "music-pip";
/// Label of the popped-out Shared Agent chat window.
pub const SHARED_CHAT_LABEL: &str = "shared-chat";

/// The kinds of window the app opens, by label.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowClass {
    /// `main` and `term-N`: the full app.
    Terminal,
    /// The music mini-player (hosts a third-party video embed).
    MusicPip,
    /// The popped-out Shared Agent chat.
    SharedChat,
    /// Anything else: no app command is meant for it.
    Other,
}

pub fn window_class(label: &str) -> WindowClass {
    if is_terminal_label(label) {
        WindowClass::Terminal
    } else if label == MUSIC_PIP_LABEL {
        WindowClass::MusicPip
    } else if label == SHARED_CHAT_LABEL {
        WindowClass::SharedChat
    } else {
        WindowClass::Other
    }
}

/// The Shared Agent operations the popped-out chat window uses (`SharedChatWindow` and what it
/// renders: the chat, the joined-PC list and the messages with a joined PC's owner).
pub const SHARED_CHAT_OPS: &[&str] = &[
    "hosts_list",
    "host_connect",
    "chat_send",
    "chat_stop",
    "host_message",
    "host_messages",
];

/// Whether the window `label` may send the Shared Agent request `request_json`. Terminal
/// windows may send any request (the service validates it); the chat window only
/// [`SHARED_CHAT_OPS`]; every other window nothing. A request whose operation cannot be read
/// is refused for the chat window (fails closed).
pub fn shared_agent_op_allowed(label: &str, request_json: &str) -> Result<(), String> {
    match window_class(label) {
        WindowClass::Terminal => Ok(()),
        WindowClass::SharedChat => {
            let op = serde_json::from_str::<serde_json::Value>(request_json)
                .ok()
                .and_then(|v| v.get("op").and_then(|op| op.as_str()).map(str::to_string));
            match op {
                Some(op) if SHARED_CHAT_OPS.contains(&op.as_str()) => Ok(()),
                Some(op) => Err(format!(
                    "The Shared Agent chat window cannot do \"{op}\"; use the main window."
                )),
                None => Err("Not a Shared Agent request.".to_string()),
            }
        }
        WindowClass::MusicPip | WindowClass::Other => {
            Err("This window cannot use the Shared Agent.".to_string())
        }
    }
}

/// Where a music-player event goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PipRoute {
    /// From the music window to the terminal windows (the player lives in `main`).
    ToTerminalWindows,
    /// From a terminal window to the music window.
    ToMusicWindow,
}

/// Events the music window sends to the player (`PIP_EVENTS` in `src/services/musicPip.ts`).
pub const PIP_EVENTS_FROM_MUSIC_WINDOW: &[&str] =
    &["kai-pip:ready", "kai-pip:message", "kai-pip:action"];
/// Events the player sends to the music window.
pub const PIP_EVENTS_TO_MUSIC_WINDOW: &[&str] = &["kai-pip:state", "kai-pip:command"];

/// Largest music-player event payload relayed (a state update or a short command).
pub const MAX_PIP_PAYLOAD_BYTES: usize = 64 * 1024;

/// Where `event` from window `label` may go, if anywhere.
pub fn music_pip_route(label: &str, event: &str) -> Result<PipRoute, String> {
    match window_class(label) {
        WindowClass::MusicPip if PIP_EVENTS_FROM_MUSIC_WINDOW.contains(&event) => {
            Ok(PipRoute::ToTerminalWindows)
        }
        WindowClass::Terminal if PIP_EVENTS_TO_MUSIC_WINDOW.contains(&event) => {
            Ok(PipRoute::ToMusicWindow)
        }
        _ => Err(format!("Window \"{label}\" cannot send \"{event}\".")),
    }
}

/// True where the webview reports frame (iframe) loads to the same navigation handler as the
/// window's own page, with nothing to tell them apart: WKWebView (macOS) and WebKitGTK (Linux).
/// WebView2 (Windows) reports only the window's own page.
pub const FRAMES_REACH_NAVIGATION_HANDLER: bool =
    cfg!(any(target_os = "macos", target_os = "linux"));

/// Scheme (lower case), host (lower case), port and path of an absolute `scheme://` URL; `None`
/// for anything else, and for an authority with user info (`a@b`) or a backslash.
fn url_parts(url: &str) -> Option<(String, String, Option<u16>, &str)> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme.is_empty()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'-' || b == b'.')
    {
        return None;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    // No user info, no backslash, no IPv6 literal: none of the allowed addresses has one.
    if authority.is_empty() || authority.contains(['@', '\\', '[']) {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port.parse::<u16>().ok()?)),
        None => (authority, None),
    };
    let path = &tail[..tail.find(['?', '#']).unwrap_or(tail.len())];
    Some((
        scheme.to_ascii_lowercase(),
        host.to_ascii_lowercase(),
        port,
        path,
    ))
}

/// Whether an app window may load `url` (S7). Every window shows the app's own page and nothing
/// else; links leave through `open_external_url_cmd` to the system browser. Allowed:
/// - the app's own page: `tauri://localhost` (macOS / Linux), `http(s)://tauri.localhost`
///   (Windows), and in a development build the dev server (`dev_server`);
/// - only where frame loads reach this check too ([`FRAMES_REACH_NAVIGATION_HANDLER`]): the
///   frames the app's pages embed, i.e. the YouTube player hosts of the page's `frame-src`, the
///   local music relay page (`http://localhost:<port>/youtube-relay.html`) and `about:blank`.
///   There a YouTube address in the window's own page is not refused by this check; the
///   player's iframe `sandbox` (no `allow-top-navigation`) is what keeps it from navigating
///   the window.
pub fn navigation_allowed(url: &str, dev_server: Option<&str>, frames_reach_handler: bool) -> bool {
    if frames_reach_handler && (url == "about:blank" || url == "about:srcdoc") {
        return true;
    }
    let Some((scheme, host, port, path)) = url_parts(url) else {
        return false;
    };
    let app_page = matches!(
        (scheme.as_str(), host.as_str(), port),
        ("tauri", "localhost", None) | ("http" | "https", "tauri.localhost", None)
    );
    if app_page {
        return true;
    }
    if let Some((dev_scheme, dev_host, dev_port, _)) = dev_server.and_then(url_parts) {
        if scheme == dev_scheme && host == dev_host && port == dev_port {
            return true;
        }
    }
    if !frames_reach_handler {
        return false;
    }
    let youtube_player = scheme == "https"
        && port.is_none()
        && (host.ends_with(".youtube.com") || host.ends_with(".youtube-nocookie.com"));
    let music_relay = scheme == "http"
        && host == "localhost"
        && port.is_some()
        && path == crate::music_relay::RELAY_PATH;
    youtube_player || music_relay
}

/// Applies [`navigation_allowed`] to every webview of the app, the `main` window from the
/// config included (a plugin's navigation hook runs for all of them). A refused navigation is
/// simply not done; nothing is opened instead.
#[cfg(feature = "tauri")]
pub fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    use tauri::Manager;
    tauri::plugin::Builder::new("kai-navigation-guard")
        .on_navigation(|webview, url| {
            let dev_server = if tauri::is_dev() {
                webview.config().build.dev_url.as_ref().map(|u| u.as_str())
            } else {
                None
            };
            let allowed =
                navigation_allowed(url.as_str(), dev_server, FRAMES_REACH_NAVIGATION_HANDLER);
            if !allowed {
                // Scheme and host only: a query string may carry something private.
                eprintln!(
                    "kai: refused to load {}://{} in window {}",
                    url.scheme(),
                    url.host_str().unwrap_or(""),
                    webview.label()
                );
            }
            allowed
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_window_labels() {
        assert_eq!(window_class("main"), WindowClass::Terminal);
        assert_eq!(window_class("term-12"), WindowClass::Terminal);
        assert_eq!(window_class("music-pip"), WindowClass::MusicPip);
        assert_eq!(window_class("shared-chat"), WindowClass::SharedChat);
        for other in ["", "term-", "shared-chat-2", "MAIN", "music"] {
            assert_eq!(window_class(other), WindowClass::Other, "{other:?}");
        }
    }

    #[test]
    fn terminal_windows_may_send_any_shared_agent_request() {
        for req in [
            r#"{"op":"share_set","enabled":true}"#,
            r#"{"op":"firewall_allow"}"#,
            r#"{"op":"chat_send","message":"hi"}"#,
            "not json",
        ] {
            assert!(shared_agent_op_allowed("main", req).is_ok(), "{req}");
            assert!(shared_agent_op_allowed("term-3", req).is_ok(), "{req}");
        }
    }

    #[test]
    fn the_chat_window_may_only_chat() {
        for op in SHARED_CHAT_OPS {
            let req = format!(r#"{{"op":"{op}"}}"#);
            assert!(
                shared_agent_op_allowed(SHARED_CHAT_LABEL, &req).is_ok(),
                "{op}"
            );
        }
        for op in [
            "share_set",
            "share_agent",
            "share_public_url",
            "invite_create",
            "firewall_allow",
            "device_grants",
            "device_remove",
            "host_terminal",
            "host_request",
            "host_join",
            "run_stop",
            "ping",
        ] {
            let req = format!(r#"{{"op":"{op}"}}"#);
            let err = shared_agent_op_allowed(SHARED_CHAT_LABEL, &req).unwrap_err();
            assert!(err.contains(op), "{err}");
        }
    }

    #[test]
    fn the_chat_window_cannot_smuggle_an_operation() {
        for req in [
            "",
            "not json",
            "[]",
            r#"{"op":null}"#,
            r#"{"op":["chat_send"]}"#,
            r#"{"op":"Chat_Send"}"#,
            r#"{"op":"chat_send "}"#,
            r#"{"OP":"chat_send"}"#,
        ] {
            assert!(
                shared_agent_op_allowed(SHARED_CHAT_LABEL, req).is_err(),
                "{req}"
            );
        }
        // A duplicate key resolves to the last value, as the service reads it.
        assert!(shared_agent_op_allowed(
            SHARED_CHAT_LABEL,
            r#"{"op":"chat_send","op":"share_set"}"#
        )
        .is_err());
    }

    #[test]
    fn other_windows_cannot_use_the_shared_agent() {
        for label in [MUSIC_PIP_LABEL, "x", ""] {
            assert!(shared_agent_op_allowed(label, r#"{"op":"chat_send"}"#).is_err());
        }
    }

    #[test]
    fn music_events_travel_only_their_own_direction() {
        for e in PIP_EVENTS_FROM_MUSIC_WINDOW {
            assert_eq!(
                music_pip_route(MUSIC_PIP_LABEL, e),
                Ok(PipRoute::ToTerminalWindows)
            );
            assert!(music_pip_route("main", e).is_err(), "{e}");
        }
        for e in PIP_EVENTS_TO_MUSIC_WINDOW {
            assert_eq!(music_pip_route("main", e), Ok(PipRoute::ToMusicWindow));
            assert_eq!(music_pip_route("term-4", e), Ok(PipRoute::ToMusicWindow));
            assert!(music_pip_route(MUSIC_PIP_LABEL, e).is_err(), "{e}");
        }
    }

    #[test]
    fn the_music_window_cannot_forge_app_events() {
        for e in [
            "pty-output",
            "pty-exit",
            "kai-open-project",
            "kai-merge-into",
            "kai-quit-requested",
            "kai-close-requested",
            "kai-integration:signin-url",
            "kai-shared-agent:event",
            "kai-pip:closed",
            "kai-pip:state",
        ] {
            assert!(music_pip_route(MUSIC_PIP_LABEL, e).is_err(), "{e}");
        }
        for label in [SHARED_CHAT_LABEL, "other"] {
            assert!(music_pip_route(label, "kai-pip:action").is_err());
            assert!(music_pip_route(label, "kai-pip:state").is_err());
        }
    }

    const DEV: Option<&str> = Some("http://localhost:1420/");

    #[test]
    fn windows_load_only_the_apps_own_page() {
        for frames in [false, true] {
            for url in [
                "tauri://localhost",
                "tauri://localhost/index.html?pip=music",
                "http://tauri.localhost/index.html?window=terminal",
                "https://tauri.localhost/",
                "TAURI://LOCALHOST/index.html",
            ] {
                assert!(navigation_allowed(url, None, frames), "{url}");
            }
            for url in [
                "https://evil.example/",
                "http://tauri.localhost.evil.example/",
                "http://tauri.localhost:8080/",
                "http://user@tauri.localhost/",
                "http://evil.example\\@tauri.localhost/",
                "tauri://evil/",
                "file:///C:/Windows/System32/",
                "javascript:alert(1)",
                "data:text/html,<p>hi</p>",
                "ms-settings:privacy",
                "kai-app://localhost/",
                "http://[::1]:1420/",
                "",
            ] {
                assert!(!navigation_allowed(url, None, frames), "{url}");
            }
            // The dev server only in a development build (it is passed in only then).
            assert!(navigation_allowed(
                "http://localhost:1420/index.html",
                DEV,
                frames
            ));
            assert!(!navigation_allowed("http://localhost:1421/", DEV, frames));
            assert!(!navigation_allowed("https://localhost:1420/", DEV, frames));
        }
        // On Windows (only the window's own page reaches the check) the dev server is not
        // allowed in a release build, nor is anything the YouTube player could navigate to.
        assert!(!navigation_allowed(
            "http://localhost:1420/index.html",
            None,
            false
        ));
        for url in [
            "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
            "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
            "http://localhost:43123/youtube-relay.html",
            "about:blank",
        ] {
            assert!(!navigation_allowed(url, None, false), "{url}");
        }
    }

    #[test]
    fn where_frames_reach_the_check_the_apps_own_embeds_still_load() {
        for url in [
            "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1",
            "https://www.youtube.com/embed?listType=playlist&list=PL1",
            "https://music.youtube.com/",
            "http://localhost:43123/youtube-relay.html?parent=tauri%3A%2F%2Flocalhost&src=x",
            "about:blank",
            "about:srcdoc",
        ] {
            assert!(navigation_allowed(url, None, true), "{url}");
        }
        for url in [
            "https://youtube.com.evil.example/",
            "https://evilyoutube.com/",
            "http://www.youtube.com/",
            "https://www.youtube.com:8443/",
            "http://localhost:43123/other.html",
            "http://localhost/youtube-relay.html",
            "http://127.0.0.1:43123/youtube-relay.html",
            "https://accounts.google.com/",
            "about:blank#x",
        ] {
            assert!(!navigation_allowed(url, None, true), "{url}");
        }
    }
}
