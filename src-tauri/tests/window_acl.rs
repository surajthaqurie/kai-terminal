//! Runtime check of the per-window command ACL (SEC-04, SEC2-08).
//!
//! Loads the application's REAL context — `tauri.conf.json`, the generated app ACL
//! manifest and `capabilities/*.json` — into Tauri's mock runtime, then invokes commands
//! the way a webview does, from windows with different labels.
//!
//! Nothing here is a hand-picked list: the commands are read from `generate_handler!` in
//! `src/lib.rs`, and what each window class may call comes from the reviewed policy
//! (`tests/window_policy.json`). Every registered command is invoked from every class of
//! window, so a command that is exposed to an unintended window, missing from the review,
//! or unreachable from the window that needs it fails here. The ACL looks only at a
//! command's NAME and the calling window's LABEL, so one stand-in handler answers for all
//! commands; the core plugin commands (`plugin:event|emit`, ...) run their real ACL check.
//! Run with:
//!
//! ```text
//! cargo test --features gui-test --manifest-path src-tauri/Cargo.toml --test window_acl
//! ```
//!
//! (needs `dist/` — `npm run build` — because the context embeds the frontend).
#![cfg(feature = "gui-test")]

use std::collections::{BTreeMap, BTreeSet};

use tauri::ipc::{CallbackFn, InvokeBody};
use tauri::test::{get_ipc_response, mock_builder, INVOKE_KEY};
use tauri::webview::InvokeRequest;
use tauri::{App, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const LIB_RS: &str = include_str!("../src/lib.rs");
const POLICY: &str = include_str!("window_policy.json");

/// The commands registered with `generate_handler!` in `src/lib.rs`, by name.
fn registered_commands() -> Vec<String> {
    let start = LIB_RS
        .find("generate_handler![")
        .expect("generate_handler! in lib.rs")
        + "generate_handler![".len();
    let end = start + LIB_RS[start..].find(']').expect("end of generate_handler!");
    LIB_RS[start..end]
        .split(',')
        .map(|entry| entry.trim())
        .filter(|entry| !entry.is_empty())
        .map(|entry| entry.rsplit("::").next().unwrap().to_string())
        .collect()
}

struct Policy {
    /// Window class -> sample labels of that class.
    samples: BTreeMap<String, Vec<String>>,
    /// Command -> window classes allowed to call it.
    commands: BTreeMap<String, BTreeSet<String>>,
}

fn policy() -> Policy {
    let v: serde_json::Value = serde_json::from_str(POLICY).expect("window_policy.json");
    let samples = v["windowClasses"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(class, def)| {
            let labels = def["samples"]
                .as_array()
                .unwrap()
                .iter()
                .map(|l| l.as_str().unwrap().to_string())
                .collect();
            (class.clone(), labels)
        })
        .collect();
    let commands = v["commands"]
        .as_object()
        .unwrap()
        .iter()
        .map(|(command, classes)| {
            let classes = classes
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c.as_str().unwrap().to_string())
                .collect();
            (command.clone(), classes)
        })
        .collect();
    Policy { samples, commands }
}

fn app() -> App<tauri::test::MockRuntime> {
    mock_builder()
        // One stand-in for every app command: the ACL is checked before any handler runs.
        .invoke_handler(|invoke| {
            invoke.resolver.resolve("handled");
            true
        })
        .build(tauri::generate_context!())
        .expect("build the app with its real ACL")
}

fn window(
    app: &App<tauri::test::MockRuntime>,
    label: &str,
) -> WebviewWindow<tauri::test::MockRuntime> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::default())
        .build()
        .expect("create window")
}

/// Calls `command` from `window` like the page's own script would.
fn invoke(window: &WebviewWindow<tauri::test::MockRuntime>, command: &str) -> Result<(), String> {
    let url = if cfg!(any(windows, target_os = "android")) {
        "http://tauri.localhost"
    } else {
        "tauri://localhost"
    };
    get_ipc_response(
        window,
        InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().unwrap(),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.to_string(),
        },
    )
    .map(|_| ())
    .map_err(|err| err.to_string())
}

fn denied_by_acl(err: &str) -> bool {
    err.to_lowercase().contains("not allowed")
}

#[test]
fn every_registered_command_is_reviewed_and_every_reviewed_command_is_registered() {
    let registered: BTreeSet<String> = registered_commands().into_iter().collect();
    let reviewed: BTreeSet<String> = policy().commands.keys().cloned().collect();
    let unreviewed: Vec<_> = registered.difference(&reviewed).collect();
    let stale: Vec<_> = reviewed.difference(&registered).collect();
    assert!(
        unreviewed.is_empty(),
        "commands registered in lib.rs but missing from tests/window_policy.json: {unreviewed:?}"
    );
    assert!(
        stale.is_empty(),
        "commands in tests/window_policy.json that lib.rs no longer registers: {stale:?}"
    );
}

#[test]
fn every_command_is_callable_exactly_from_the_windows_the_policy_allows() {
    let policy = policy();
    let app = app();
    let mut failures = Vec::new();
    for (class, labels) in &policy.samples {
        for label in labels {
            let w = window(&app, label);
            for command in registered_commands() {
                let allowed = policy.commands[&command].contains(class);
                match (allowed, invoke(&w, &command)) {
                    (true, Err(err)) => failures.push(format!(
                        "{label} ({class}) must be allowed {command}: {err}"
                    )),
                    (false, Ok(())) => {
                        failures.push(format!("{label} ({class}) must NOT be allowed {command}"))
                    }
                    (false, Err(err)) if !denied_by_acl(&err) => failures.push(format!(
                        "{label} ({class}) calling {command} must be refused by the ACL, got: {err}"
                    )),
                    _ => {}
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Core (plugin) commands for a window class: `false` = the ACL must refuse it; `true` = the ACL
/// lets it through (the call itself may then fail on its missing arguments, which is fine).
fn core_expectations(class: &str) -> Vec<(&'static str, bool)> {
    let terminal = class == "terminal";
    let music = class == "music-pip";
    let chat = class == "shared-chat";
    vec![
        // No window can emit events: forging `pty-output`, `kai-open-project`, ... (SEC2-08).
        ("plugin:event|emit", false),
        ("plugin:event|emit_to", false),
        ("plugin:event|listen", terminal || music || chat),
        ("plugin:event|unlisten", terminal || music || chat),
        ("plugin:window|close", terminal),
        ("plugin:window|minimize", terminal),
        ("plugin:window|toggle_maximize", terminal),
        ("plugin:window|internal_toggle_maximize", terminal),
        ("plugin:window|is_maximized", terminal),
        ("plugin:window|get_all_windows", terminal),
        ("plugin:window|start_dragging", terminal || music),
        ("plugin:window|scale_factor", music),
        ("plugin:app|version", terminal),
        // What `core:default` used to grant and nothing uses.
        ("plugin:window|destroy", false),
        ("plugin:window|set_title", false),
        ("plugin:window|set_always_on_top", false),
        ("plugin:window|set_size", false),
        ("plugin:webview|create_webview_window", false),
        ("plugin:webview|internal_toggle_devtools", false),
        ("plugin:path|resolve_directory", false),
        ("plugin:menu|new", false),
        ("plugin:tray|new", false),
        ("plugin:image|new", false),
        ("plugin:app|app_show", false),
        ("plugin:app|name", false),
    ]
}

#[test]
fn core_permissions_are_exactly_what_each_window_uses() {
    let policy = policy();
    let app = app();
    let mut failures = Vec::new();
    for (class, labels) in &policy.samples {
        for label in labels {
            let w = window(&app, label);
            for (command, allowed) in core_expectations(class) {
                let result = invoke(&w, command);
                let refused = matches!(&result, Err(err) if denied_by_acl(err));
                if allowed && refused {
                    failures.push(format!(
                        "{label} ({class}) must be allowed {command}: {result:?}"
                    ));
                }
                if !allowed && !refused {
                    failures.push(format!(
                        "{label} ({class}) must be refused {command} by the ACL, got {result:?}"
                    ));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn the_secondary_windows_cannot_start_processes_or_touch_the_system() {
    let app = app();
    for label in ["music-pip", "shared-chat", "anything-else"] {
        let w = window(&app, label);
        for command in [
            "create_pty",
            "write_to_pty",
            "pty_reattach_take",
            "quit_app",
            "run_integration_rpc_cmd",
            "download_update_asset_cmd",
            "launch_update_installer_cmd",
            "setup_agent_mcp_cmd",
            "shared_agent_stop_cmd",
            "open_terminal_window",
        ] {
            let err = invoke(&w, command).expect_err(command);
            assert!(denied_by_acl(&err), "{label} {command}: {err}");
        }
    }
}
