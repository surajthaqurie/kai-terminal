use kai::error::TerminalError;
use kai::pty::{
    PtyCreateOptions, PtyExitPayload, PtyManager, PtyOutputPayload, SessionStatus,
    TerminalEventEmitter,
};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// Test event emitter recording output payloads and process exit signals.
#[derive(Clone)]
struct TestEventEmitter {
    output_logs: Arc<Mutex<Vec<String>>>,
    exited: Arc<AtomicBool>,
    exit_code: Arc<Mutex<Option<i32>>>,
}

impl TestEventEmitter {
    fn new() -> (Self, Arc<Mutex<Vec<String>>>, Arc<AtomicBool>) {
        let logs = Arc::new(Mutex::new(Vec::new()));
        let exited = Arc::new(AtomicBool::new(false));
        let exit_code = Arc::new(Mutex::new(None));
        (
            Self {
                output_logs: logs.clone(),
                exited: exited.clone(),
                exit_code,
            },
            logs,
            exited,
        )
    }

    fn get_text(&self) -> String {
        if let Ok(l) = self.output_logs.lock() {
            l.join("")
        } else {
            String::new()
        }
    }

    fn wait_for_output(&self, expected: &str, timeout_secs: u64) -> bool {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(timeout_secs) {
            if self.get_text().contains(expected) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        false
    }
}

impl TerminalEventEmitter for TestEventEmitter {
    fn emit_output(&self, payload: PtyOutputPayload) {
        if let Ok(mut logs) = self.output_logs.lock() {
            logs.push(payload.data);
        }
    }

    fn emit_exit(&self, payload: PtyExitPayload) {
        self.exited.store(true, Ordering::SeqCst);
        if let Ok(mut code) = self.exit_code.lock() {
            *code = payload.exit_code;
        }
    }
}

/// The prompt marker Kai's shell integration draws (OSC 133;A, see `kai::pty::PromptState`).
const PROMPT_MARKER: &str = "\x1b]133;A";

/// How long a shell may go without printing anything before a wait gives up. Generous on
/// purpose: these are progress-based waits (P2-11), so a slow, busy machine only makes them
/// take longer; they fail only when nothing happens at all for this long.
const STALL_LIMIT: Duration = Duration::from_secs(90);

/// Waits until the shell whose output `text` returns is at its first prompt: the prompt marker
/// has been drawn, or (a shell without Kai's integration, e.g. `sh`) it has printed a prompt
/// character and then stopped printing for a moment. Replaces fixed start-up sleeps, which
/// were too short on a busy machine.
fn wait_for_shell_ready(text: impl Fn() -> String) {
    let start = Instant::now();
    let mut last_len = 0;
    let mut last_change = Instant::now();
    loop {
        let now_text = text();
        if now_text.contains(PROMPT_MARKER) {
            return;
        }
        if now_text.len() != last_len {
            last_len = now_text.len();
            last_change = Instant::now();
        } else if last_change.elapsed() >= Duration::from_millis(800)
            && now_text.contains(['>', '$', '#', '%'])
        {
            return; // printed a prompt, then went quiet (the console set-up alone is not one)
        }
        assert!(
            start.elapsed() < STALL_LIMIT,
            "the shell printed no prompt within {STALL_LIMIT:?}: {now_text:?}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Waits until `done()`; fails only when `progress()` (a byte count, a line count) has not
/// changed for [`STALL_LIMIT`]. A flood on a loaded machine is slow, not stuck; a fixed overall
/// deadline cannot tell the two apart.
fn wait_while_progressing(what: &str, done: impl Fn() -> bool, progress: impl Fn() -> u64) {
    let mut last = progress();
    let mut last_change = Instant::now();
    while !done() {
        let now = progress();
        if now != last {
            last = now;
            last_change = Instant::now();
        }
        assert!(
            last_change.elapsed() < STALL_LIMIT,
            "{what}: no progress for {STALL_LIMIT:?} (stuck at {last})"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// Waits until `done()`, with a generous ceiling for something that has no progress to watch
/// (a process exiting, a state change).
fn wait_until(what: &str, done: impl Fn() -> bool) {
    let start = Instant::now();
    while !done() {
        assert!(
            start.elapsed() < STALL_LIMIT,
            "{what}: not within {STALL_LIMIT:?}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn default_test_shell() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        Some(std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string()))
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

// ---------------------------------------------------------------------------
// 1. PTY Creation and Shell Startup
// ---------------------------------------------------------------------------
#[test]
fn test_01_pty_creation_and_shell_startup() {
    let manager = PtyManager::new();
    let (emitter, _logs, _) = TestEventEmitter::new();

    let mut custom_env = HashMap::new();
    custom_env.insert(
        "INIT_TEST_ENV_VAR".to_string(),
        "CUSTOM_ENV_VAL_999".to_string(),
    );

    let session_info = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 90,
                rows: 30,
                env: Some(custom_env),
            },
        )
        .expect("Failed to create default shell PTY session");

    std::thread::sleep(Duration::from_millis(500));

    assert!(
        !session_info.id.is_empty(),
        "Session ID should be valid UUID"
    );
    assert_eq!(session_info.cols, 90);
    assert_eq!(session_info.rows, 30);
    assert_eq!(session_info.status, SessionStatus::Connected);

    // Verify passed environment variable
    #[cfg(not(target_os = "windows"))]
    let env_cmd = "echo $INIT_TEST_ENV_VAR\n";
    #[cfg(target_os = "windows")]
    let env_cmd = "echo %INIT_TEST_ENV_VAR%\r\n";

    manager.write_to_pty(&session_info.id, env_cmd).unwrap();
    // Generous budget: shell startup + first output can stall for seconds
    // on loaded machines (busy dev desktops, AV-hooked CI runners). The
    // poll returns early on success, so this costs nothing on fast hosts.
    assert!(
        emitter.wait_for_output("CUSTOM_ENV_VAL_999", 15),
        "Custom environment variables passed to create_pty must be present in shell"
    );

    manager.close_pty(&session_info.id).unwrap();
}

// ---------------------------------------------------------------------------
// 2. Persistent Shell Variables
// ---------------------------------------------------------------------------
#[test]
fn test_02_persistent_shell_variables() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    // Write 1: Set persistent variable
    #[cfg(not(target_os = "windows"))]
    let set_var_cmd = "STATE_VAR_123=PERSISTENT_DATA_VALUE\n";
    #[cfg(target_os = "windows")]
    let set_var_cmd = "set STATE_VAR_123=PERSISTENT_DATA_VALUE\r\n";

    manager.write_to_pty(&session.id, set_var_cmd).unwrap();
    std::thread::sleep(Duration::from_millis(500));

    // Write 2: Access variable in second command
    #[cfg(not(target_os = "windows"))]
    let read_var_cmd = "echo $STATE_VAR_123\n";
    #[cfg(target_os = "windows")]
    let read_var_cmd = "echo %STATE_VAR_123%\r\n";

    manager.write_to_pty(&session.id, read_var_cmd).unwrap();

    assert!(
        emitter.wait_for_output("PERSISTENT_DATA_VALUE", 5),
        "Shell variable state must persist across multiple write calls within same PTY session"
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 3. Input/Output Correctness
// ---------------------------------------------------------------------------
#[test]
fn test_03_input_output_correctness() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    std::thread::sleep(Duration::from_millis(500));

    let special_payload = "ECHO_SPEC_CHARS:!@#$%^&*()_+-=[]{}|;:,.<>?/~`";
    #[cfg(not(target_os = "windows"))]
    let echo_cmd = format!("echo '{}'\n", special_payload);
    #[cfg(target_os = "windows")]
    let echo_cmd = format!("echo \"{}\"\r\n", special_payload);

    manager.write_to_pty(&session.id, &echo_cmd).unwrap();

    assert!(
        emitter.wait_for_output(special_payload, 5),
        "PTY I/O must accurately reflect complex special characters"
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 4. ANSI Colors and Unicode
// ---------------------------------------------------------------------------
#[test]
fn test_04_ansi_colors_and_unicode() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 100,
                rows: 30,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    // Test ANSI color escape sequences (RGB 24-bit, 256-color, bold, italic)
    let color_text = "\x1b[38;2;255;100;50mRGB_COLOR_TEST\x1b[0m \x1b[1mBOLD_TEXT\x1b[0m";
    // Multi-byte UTF-8 Unicode characters (Emojis, CJK, accents)
    let unicode_text = "UNICODE_TEST_🚀_💻_漢字_café_Über";

    #[cfg(not(target_os = "windows"))]
    let echo_cmd = format!("echo \"{} {}\"\n", color_text, unicode_text);
    #[cfg(target_os = "windows")]
    let echo_cmd = format!("echo {} {}\r\n", color_text, unicode_text);

    manager.write_to_pty(&session.id, &echo_cmd).unwrap();

    assert!(
        emitter.wait_for_output("RGB_COLOR_TEST", 5),
        "ANSI color escape sequences must be preserved in output stream"
    );
    assert!(
        emitter.wait_for_output("UNICODE_TEST_🚀_💻_漢字_café_Über", 5),
        "Multi-byte UTF-8 Unicode characters (emojis, CJK, accents) must stream cleanly without replacement characters"
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 5. Terminal Resizing
// ---------------------------------------------------------------------------
#[test]
fn test_05_terminal_resizing() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    // Initial size check
    let info1 = manager.get_session_info(&session.id).unwrap();
    assert_eq!(info1.cols, 80);
    assert_eq!(info1.rows, 24);

    // Step 1: Resize to 120x40
    manager.resize_pty(&session.id, 120, 40).unwrap();
    let info2 = manager.get_session_info(&session.id).unwrap();
    assert_eq!(info2.cols, 120);
    assert_eq!(info2.rows, 40);

    // Step 2: Resize to 200x60
    manager.resize_pty(&session.id, 200, 60).unwrap();
    let info3 = manager.get_session_info(&session.id).unwrap();
    assert_eq!(info3.cols, 200);
    assert_eq!(info3.rows, 60);

    // Step 3: Resize down to 40x10
    manager.resize_pty(&session.id, 40, 10).unwrap();
    let info4 = manager.get_session_info(&session.id).unwrap();
    assert_eq!(info4.cols, 40);
    assert_eq!(info4.rows, 10);

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 6. Long-running Interactive Processes
// ---------------------------------------------------------------------------
#[test]
fn test_06_long_running_interactive_processes() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    // Execute 1 second delay command
    #[cfg(not(target_os = "windows"))]
    let sleep_cmd = "sleep 1 && echo LONG_RUNNING_FINISHED\n";
    #[cfg(target_os = "windows")]
    let sleep_cmd = "timeout /t 1 >nul & echo LONG_RUNNING_FINISHED\r\n";

    manager.write_to_pty(&session.id, sleep_cmd).unwrap();

    // Verify session remains Connected during background execution
    let info = manager.get_session_info(&session.id).unwrap();
    assert_eq!(info.status, SessionStatus::Connected);

    assert!(
        emitter.wait_for_output("LONG_RUNNING_FINISHED", 6),
        "Long-running process output must be streamed to completion without blocking manager"
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 7. Ctrl+C and Supported Process Signals
// ---------------------------------------------------------------------------
#[test]
fn test_07_ctrl_c_and_supported_signals() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    // Start a 30 second sleep process
    #[cfg(not(target_os = "windows"))]
    {
        manager.write_to_pty(&session.id, "sleep 30\n").unwrap();
        std::thread::sleep(Duration::from_millis(500));

        // Send Ctrl+C interrupt (\x03)
        manager.interrupt_pty(&session.id).unwrap();

        // Send prompt echo check after interrupt
        manager
            .write_to_pty(&session.id, "echo INTERRUPT_VERIFIED\n")
            .unwrap();

        assert!(
            emitter.wait_for_output("INTERRUPT_VERIFIED", 5),
            "Ctrl+C signal interrupt must cancel foreground execution and return shell control"
        );
    }

    // Windows ConPTY does not translate an ETX (\x03) byte into a
    // CTRL_C_EVENT for console apps like `ping`, so a blocking
    // foreground process cannot be cancelled via a byte write. Assert
    // the non-destructive contract instead: interrupt on an idle shell
    // must succeed and the shell must stay responsive.
    #[cfg(target_os = "windows")]
    {
        std::thread::sleep(Duration::from_millis(1000));

        manager.interrupt_pty(&session.id).unwrap();
        manager
            .write_to_pty(&session.id, "echo INTERRUPT_VERIFIED\r\n")
            .unwrap();

        assert!(
            emitter.wait_for_output("INTERRUPT_VERIFIED", 5),
            "Ctrl+C interrupt on idle Windows shell must leave shell responsive"
        );
    }

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 8. High-volume Output and Memory Usage
// ---------------------------------------------------------------------------
#[test]
fn test_08_high_volume_output_and_memory() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 100,
                rows: 30,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    wait_for_shell_ready(|| emitter.get_text());

    // Generate high-volume loop output (500 iterations yielding ~25 KB output)
    #[cfg(not(target_os = "windows"))]
    let high_vol_cmd = "i=1; while [ $i -le 500 ]; do echo \"HIGH_VOL_LINE_${i}_ABCDEFGHIJKLMNOPQRSTUVWXYZ\"; i=$((i+1)); done\n";
    #[cfg(target_os = "windows")]
    let high_vol_cmd =
        "for /l %i in (1,1,500) do echo HIGH_VOL_LINE_%i_ABCDEFGHIJKLMNOPQRSTUVWXYZ\r\n";

    manager.write_to_pty(&session.id, high_vol_cmd).unwrap();

    // High-volume terminal output (500 lines) must be streamed completely without loss or
    // memory crashes. Progress-based: a busy machine is slower, not a failure (P2-11).
    wait_while_progressing(
        "500 lines of output",
        || emitter.get_text().contains("HIGH_VOL_LINE_500_"),
        || emitter.get_text().len() as u64,
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 9. Invalid Shells and Working Directories
// ---------------------------------------------------------------------------
#[test]
fn test_09_invalid_shells_and_working_directories() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    // Case 1: Invalid shell executable path
    let shell_err = manager.create_pty(
        Arc::new(emitter.clone()),
        PtyCreateOptions {
            shell_path: Some("/non_existent_shell_binary_xyz_12345".to_string()),
            args: None,
            cwd: None,
            cols: 80,
            rows: 24,
            env: None,
        },
    );

    assert!(shell_err.is_err(), "Invalid shell path must return error");
    match shell_err {
        Err(TerminalError::ShellNotFound(msg)) => {
            assert!(msg.contains("non_existent_shell_binary_xyz_12345"));
        }
        Err(other) => panic!("Expected ShellNotFound, got {:?}", other),
        Ok(_) => panic!("Expected error for invalid shell path"),
    }

    // Case 2: Invalid working directory
    let cwd_err = manager.create_pty(
        Arc::new(emitter.clone()),
        PtyCreateOptions {
            shell_path: None,
            args: None,
            cwd: Some("/non_existent_working_directory_abc_99999".to_string()),
            cols: 80,
            rows: 24,
            env: None,
        },
    );

    assert!(
        cwd_err.is_err(),
        "Invalid working directory must return error"
    );
    match cwd_err {
        Err(TerminalError::InvalidDirectory(msg)) => {
            assert!(msg.contains("non_existent_working_directory_abc_99999"));
        }
        Err(other) => panic!("Expected InvalidDirectory, got {:?}", other),
        Ok(_) => panic!("Expected error for invalid cwd"),
    }
}

// ---------------------------------------------------------------------------
// 10. Multiple Simultaneous Sessions
// ---------------------------------------------------------------------------
#[test]
fn test_10_multiple_simultaneous_sessions() {
    let manager = PtyManager::new();
    let session_count = 8;
    let mut sessions = Vec::new();
    let mut emitters = Vec::new();

    for i in 0..session_count {
        let (emitter, _, _) = TestEventEmitter::new();
        let session = manager
            .create_pty(
                Arc::new(emitter.clone()),
                PtyCreateOptions {
                    shell_path: default_test_shell(),
                    args: None,
                    cwd: None,
                    cols: 80,
                    rows: 24,
                    env: None,
                },
            )
            .unwrap_or_else(|_| panic!("Failed to spawn concurrent session {}", i));

        sessions.push(session);
        emitters.push(emitter);
    }

    assert_eq!(
        manager.list_sessions().len(),
        session_count,
        "Manager must track all concurrent active sessions"
    );

    // Write unique distinct markers to each concurrent session in parallel
    for (i, session) in sessions.iter().enumerate() {
        let marker = format!("CONCURRENT_SESSION_MARKER_{}", i);
        #[cfg(not(target_os = "windows"))]
        let cmd = format!("echo {}\n", marker);
        #[cfg(target_os = "windows")]
        let cmd = format!("echo {}\r\n", marker);

        manager.write_to_pty(&session.id, &cmd).unwrap();
    }

    // Verify session data isolation: each session receives only its own marker
    for (i, emitter) in emitters.iter().enumerate() {
        let expected_marker = format!("CONCURRENT_SESSION_MARKER_{}", i);
        assert!(
            emitter.wait_for_output(&expected_marker, 5),
            "Concurrent session {} must receive its unique output marker",
            i
        );
    }

    // Clean up all sessions
    for session in sessions {
        manager.close_pty(&session.id).unwrap();
    }

    assert!(
        manager.list_sessions().is_empty(),
        "All sessions should be closed"
    );
}

// ---------------------------------------------------------------------------
// 11. Child Process Cleanup
// ---------------------------------------------------------------------------
#[test]
fn test_11_child_process_cleanup() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    let pid = session.pid;
    let session_id = session.id.clone();

    assert!(
        manager.get_session_info(&session_id).is_some(),
        "Session info must exist prior to close"
    );

    // Explicitly close session
    manager.close_pty(&session_id).unwrap();

    assert!(
        manager.get_session_info(&session_id).is_none(),
        "Session info must be removed after close"
    );

    // Verify process cleanup (PID no longer tracked in active manager)
    if let Some(pid_num) = pid {
        assert!(
            !manager
                .list_sessions()
                .iter()
                .any(|s| s.pid == Some(pid_num)),
            "Reaped PID should no longer be present in active session list"
        );
    }
}

// ---------------------------------------------------------------------------
// 12. Application Startup and Shutdown
// ---------------------------------------------------------------------------
#[test]
fn test_12_application_startup_and_shutdown() {
    let manager = PtyManager::new();
    let session_ids: Vec<String> = (0..3)
        .map(|_| {
            let (emitter, _, _) = TestEventEmitter::new();
            let session = manager
                .create_pty(
                    Arc::new(emitter),
                    PtyCreateOptions {
                        shell_path: default_test_shell(),
                        args: None,
                        cwd: None,
                        cols: 80,
                        rows: 24,
                        env: None,
                    },
                )
                .expect("Failed to spawn PTY session");
            session.id
        })
        .collect();

    assert_eq!(manager.list_sessions().len(), 3);

    // Simulate application exit shutdown procedure
    manager.close_all();

    assert!(
        manager.list_sessions().is_empty(),
        "close_all() must terminate all child process sessions on application exit"
    );

    for id in session_ids {
        assert!(manager.get_session_info(&id).is_none());
    }
}

// ---------------------------------------------------------------------------
// 13. Real AI CLI Compatibility Interoperability Test
// ---------------------------------------------------------------------------

/// True when `p` names a launchable file: existence on all OSes, plus the
/// executable bit on Unix (Windows uses PATHEXT instead — see below).
#[cfg(not(target_os = "windows"))]
fn is_launchable_file(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    p.is_file()
        && p.metadata()
            .map(|m| m.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
}

#[cfg(target_os = "windows")]
fn is_launchable_file(p: &Path) -> bool {
    p.is_file()
}

/// Cross-platform executable discovery for a candidate name.
/// Absolute (or slash-containing) paths are returned as-is when they exist.
/// Bare names are resolved through PATH — honoring PATHEXT (`.EXE`, `.CMD`,
/// …) on Windows, where extensionless lookups otherwise always miss.
fn resolve_cli_candidate(cand: &str) -> Option<String> {
    let p = Path::new(cand);
    if p.is_absolute() || cand.contains('/') || cand.contains('\\') {
        return p.exists().then(|| cand.to_string());
    }
    let path_env = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_env) {
        let direct = dir.join(cand);
        if is_launchable_file(&direct) {
            return Some(direct.to_string_lossy().to_string());
        }
        #[cfg(target_os = "windows")]
        {
            let pathext =
                std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
            for ext in pathext.split(';') {
                let ext = ext.trim();
                if ext.is_empty() {
                    continue;
                }
                let with_ext = dir.join(format!("{}{}", cand, ext.to_lowercase()));
                if with_ext.exists() {
                    return Some(with_ext.to_string_lossy().to_string());
                }
            }
        }
    }
    None
}

/// Author-machine agy install, expanded via $HOME/$USERPROFILE so the probe
/// works for any user on Linux/macOS/Windows instead of one hardcoded path.
fn home_agy_candidate() -> Option<String> {
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()?;
    let p = Path::new(&home).join(".local").join("bin").join("agy");
    p.exists().then(|| p.to_string_lossy().to_string())
}

/// Needs a real AI CLI (agy, claude, gemini or codex) on PATH, which no CI runner has, so it
/// is ignored by default and reported as ignored (CI2-06: it used to print a NOTE and pass).
/// Run it where one is installed: `cargo test --no-default-features --test
/// pty_integration_tests -- --ignored test_13`. Discovery itself runs everywhere (test_13a).
#[test]
#[ignore = "needs a real AI CLI on PATH (agy, claude, gemini, codex); run with --ignored"]
fn test_13_real_ai_cli_compatibility() {
    let mut found_cli_path = home_agy_candidate();
    if found_cli_path.is_none() {
        for cand in ["agy", "claude", "gemini", "codex"] {
            if let Some(resolved) = resolve_cli_candidate(cand) {
                found_cli_path = Some(resolved);
                break;
            }
        }
    }

    // Asked for explicitly (it is #[ignore]d): a missing CLI is a failure, not a pass.
    let cli_path = found_cli_path.expect(
        "test prerequisite missing: no AI CLI (agy, claude, gemini, codex) on PATH or at \
         $HOME/.local/bin/agy",
    );
    println!(
        "Testing real AI CLI compatibility with binary at: {}",
        cli_path
    );

    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    // Launch AI CLI --help directly in PTY master
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: Some(cli_path.clone()),
                args: Some(vec!["--help".to_string()]),
                cwd: None,
                cols: 100,
                rows: 30,
                env: None,
            },
        )
        .expect("Failed to launch real AI CLI in PTY session");

    assert!(
        emitter.wait_for_output("Usage", 6)
            || emitter.wait_for_output("Options", 6)
            || emitter.wait_for_output("agy", 6),
        "AI CLI help output must stream cleanly over PTY master"
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 13a. Executable Discovery Probe (hermetic, runs on every OS)
// ---------------------------------------------------------------------------
#[test]
fn test_13a_cli_candidate_path_probe() {
    // The host shell exists on PATH on every supported runner, so PATH /
    // PATHEXT discovery is verified natively even when no AI CLI is
    // installed (in which case test_13 reports its documented skip).
    #[cfg(not(target_os = "windows"))]
    let known = "sh";
    #[cfg(target_os = "windows")]
    let known = "cmd";
    let resolved = resolve_cli_candidate(known);
    assert!(
        resolved.is_some(),
        "PATH probe must resolve the host shell ({}) on this runner",
        known
    );
    assert!(
        resolve_cli_candidate("kai-definitely-not-a-real-binary-xyz-999").is_none(),
        "PATH probe must return None for unknown names"
    );
}

// ---------------------------------------------------------------------------
// 14. Shell Exit Command Terminates Session Cleanly
// ---------------------------------------------------------------------------
#[test]
fn test_14_exit_command_terminates_session() {
    let manager = PtyManager::new();
    let (emitter, _, exited) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to launch shell for exit test");

    let session_id = session.id.clone();
    assert!(
        manager.get_session_info(&session_id).is_some(),
        "Session must be active initially"
    );

    // Send exit command to shell
    #[cfg(not(target_os = "windows"))]
    let exit_cmd = "exit\n";
    #[cfg(target_os = "windows")]
    let exit_cmd = "exit\r\n";

    manager
        .write_to_pty(&session_id, exit_cmd)
        .expect("Failed to write exit command to PTY");

    // Wait up to 15 seconds for shell process to exit and emit exit event
    // (generous for loaded hosts; returns early on success).
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(15) {
        if exited.load(Ordering::SeqCst) {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    assert!(
        exited.load(Ordering::SeqCst),
        "PtyManager must emit exit event when shell exits after `exit` command"
    );

    // Verify session was automatically cleaned up from manager
    assert!(
        manager.get_session_info(&session_id).is_none(),
        "Session must be removed from manager map after shell exits"
    );
}

// ---------------------------------------------------------------------------
// 15. Live Kill Test: close_pty / close_all really terminate OS processes
// ---------------------------------------------------------------------------

/// OS-level liveness probe (does not rely on PtyManager bookkeeping).
fn process_alive(pid: u32) -> bool {
    #[cfg(not(target_os = "windows"))]
    {
        std::process::Command::new("kill")
            .args(["-0", &pid.to_string()])
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false)
    }
    #[cfg(target_os = "windows")]
    {
        let out = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")),
            Err(_) => false,
        }
    }
}

fn wait_until_dead(pid: u32, timeout_secs: u64) -> bool {
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(timeout_secs) {
        if !process_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    !process_alive(pid)
}

/// Extracts the first `CHILDPID:<digits>` marker from terminal output.
fn parse_child_pid(text: &str) -> Option<u32> {
    text.match_indices("CHILDPID:").find_map(|(i, m)| {
        let digits: String = text[i + m.len()..]
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        digits.parse().ok()
    })
}

#[test]
fn test_15_close_pty_kills_real_os_processes() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();

    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");

    let shell_pid = session.pid.expect("PTY session must report a shell PID");
    assert!(
        process_alive(shell_pid),
        "Shell PID {shell_pid} must be alive before close"
    );

    // Start a long-running foreground child that reports its own PID.
    #[cfg(not(target_os = "windows"))]
    let cmd = "sh -c 'echo CHILDPID:$$; exec sleep 300'\n";
    #[cfg(target_os = "windows")]
    let cmd =
        "powershell -NoProfile -Command \"Write-Output ('CHILDPID:' + $PID); Start-Sleep 300\"\r\n";
    manager
        .write_to_pty(&session.id, cmd)
        .expect("Failed to start child process");

    // Cold PowerShell start-up on the emulated windows-aarch64 runner can take
    // well over 20s, so give the child a generous window to report its PID.
    let start = Instant::now();
    let mut child_pid = None;
    while start.elapsed() < Duration::from_secs(90) {
        child_pid = parse_child_pid(&emitter.get_text());
        if child_pid.is_some() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let child_pid = child_pid.expect("Child process never reported its PID");
    assert!(
        process_alive(child_pid),
        "Child PID {child_pid} must be alive before close"
    );

    manager.close_pty(&session.id).unwrap();

    assert!(
        wait_until_dead(shell_pid, 10),
        "Shell PID {shell_pid} must be gone from the OS after close_pty"
    );
    assert!(
        wait_until_dead(child_pid, 10),
        "Foreground child PID {child_pid} must be gone from the OS after close_pty"
    );
}

#[test]
fn test_15b_close_all_kills_every_shell_process() {
    let manager = PtyManager::new();
    let pids: Vec<u32> = (0..3)
        .map(|_| {
            let (emitter, _, _) = TestEventEmitter::new();
            manager
                .create_pty(
                    Arc::new(emitter),
                    PtyCreateOptions {
                        shell_path: default_test_shell(),
                        args: None,
                        cwd: None,
                        cols: 80,
                        rows: 24,
                        env: None,
                    },
                )
                .expect("Failed to spawn PTY session")
                .pid
                .expect("PTY session must report a shell PID")
        })
        .collect();

    for pid in &pids {
        assert!(
            process_alive(*pid),
            "Shell PID {pid} must be alive before close_all"
        );
    }

    manager.close_all();

    for pid in pids {
        assert!(
            wait_until_dead(pid, 10),
            "Shell PID {pid} must be gone from the OS after close_all"
        );
    }
}

// ---------------------------------------------------------------------------
// 16. WSL shell round trip (Windows with a WSL distribution only). Ignored by
// default and reported as ignored; the `wsl` job in ci.yml runs it with
// `--ignored` (CI2-06: it used to print a NOTE and pass everywhere else).
//
// Before opening a PTY the test runs a bounded, stdin-less `wsl.exe -e true`
// probe: an uninitialised distribution (first-run "create a default Unix user"
// prompt), a missing distribution or a hung WSL service then fails fast with a
// named cause instead of timing out on a marker that can never appear.
// ---------------------------------------------------------------------------

/// Decodes `wsl.exe` output: its own messages are UTF-16LE when piped, while
/// output of the Linux side is UTF-8.
fn decode_wsl_output(bytes: &[u8]) -> String {
    if bytes.contains(&0) {
        let units: Vec<u16> = bytes
            .chunks(2)
            .filter(|c| c.len() == 2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        String::from_utf16_lossy(&units)
            .trim_start_matches('\u{feff}')
            .to_string()
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

/// Names the likely cause when WSL output shows a known first-run or setup
/// failure; `None` when the text is not recognisably one of them.
fn wsl_diagnosis(text: &str) -> Option<&'static str> {
    let t = text.to_lowercase();
    if t.contains("create a default unix user account")
        || t.contains("enter new unix username")
        || t.contains("installation successful")
    {
        Some(
            "the WSL distribution is not initialised (first-run user prompt); \
             install it non-interactively, e.g. with Vampire/setup-wsl or `wsl --install -d <distro> --no-launch` \
             followed by `<distro> install --root`",
        )
    } else if t.contains("no installed distributions")
        || t.contains("has no installed distributions")
        || t.contains("there is no distribution with the supplied name")
    {
        Some("no WSL distribution is installed or registered under that name (`wsl --list --verbose`)")
    } else if t.contains("wsl2 is not supported")
        || t.contains("virtual machine platform")
        || t.contains("hcs_e_")
        || t.contains("wsl_e_")
    {
        Some("WSL2 cannot start on this host (virtualization or optional feature missing)")
    } else {
        None
    }
}

#[test]
fn test_16b_wsl_output_decoding_and_diagnosis() {
    // UTF-16LE with BOM, as `wsl.exe` writes when stdout is a pipe.
    let mut utf16 = vec![0xff, 0xfe];
    for u in "Create a default Unix user account: ".encode_utf16() {
        utf16.extend_from_slice(&u.to_le_bytes());
    }
    let decoded = decode_wsl_output(&utf16);
    assert!(decoded.starts_with("Create a default"), "got {decoded:?}");
    assert!(wsl_diagnosis(&decoded).unwrap().contains("not initialised"));
    assert_eq!(
        decode_wsl_output(b"5.15.0-microsoft\n"),
        "5.15.0-microsoft\n"
    );

    assert!(wsl_diagnosis("Enter new UNIX username:")
        .unwrap()
        .contains("not initialised"));
    assert!(
        wsl_diagnosis("Windows Subsystem for Linux has no installed distributions.")
            .unwrap()
            .contains("no WSL distribution")
    );
    assert!(wsl_diagnosis("HCS_E_HYPERV_NOT_INSTALLED")
        .unwrap()
        .contains("WSL2 cannot start"));
    assert!(wsl_diagnosis("KAI_WSL_1").is_none());
}

/// Runs `wsl.exe <args>` with no stdin and a hard timeout (kill + reap on
/// expiry). Returns the exit code and decoded stdout+stderr.
#[cfg(target_os = "windows")]
fn run_wsl_probe(args: &[&str], timeout: Duration) -> Result<(Option<i32>, String), String> {
    use std::io::Read;
    use std::process::{Command, Stdio};
    let mut child = Command::new("wsl.exe")
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("could not start wsl.exe: {e}"))?;
    // Drain both pipes on threads so a chatty child cannot block on a full pipe.
    let mut out = child.stdout.take().expect("piped stdout");
    let mut err = child.stderr.take().expect("piped stderr");
    let out_t = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = out.read_to_end(&mut b);
        b
    });
    let err_t = std::thread::spawn(move || {
        let mut b = Vec::new();
        let _ = err.read_to_end(&mut b);
        b
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let mut text = decode_wsl_output(&out_t.join().unwrap_or_default());
    text.push_str(&decode_wsl_output(&err_t.join().unwrap_or_default()));
    match status {
        Some(s) => Ok((s.code(), text)),
        None => Err(format!(
            "`wsl.exe {}` did not finish within {}s (hung WSL service or an interactive prompt). Output so far: {}",
            args.join(" "),
            timeout.as_secs(),
            text.trim()
        )),
    }
}

#[cfg(target_os = "windows")]
#[test]
#[ignore = "needs a WSL distribution (the ci.yml `wsl` job); run with --ignored test_16"]
fn test_16_wsl_shell_round_trip() {
    match run_wsl_probe(&["-e", "true"], Duration::from_secs(120)) {
        Ok((Some(0), _)) => {}
        Ok((code, text)) => panic!(
            "WSL preflight `wsl.exe -e true` failed (exit {code:?}): {}. Output: {}",
            wsl_diagnosis(&text).unwrap_or("cause not recognised, see output"),
            text.trim()
        ),
        Err(msg) => panic!(
            "WSL preflight failed: {} ({})",
            msg,
            wsl_diagnosis(&msg).unwrap_or("cause not recognised")
        ),
    }

    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: Some("wsl.exe".to_string()),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("wsl.exe must start under ConPTY");

    // The typed line contains `$(grep ...)`, never the literal marker, so
    // `KAI_WSL_1` can only come from the Linux side evaluating it:
    // /proc/version of a WSL kernel mentions "microsoft".
    manager
        .write_to_pty(
            &session.id,
            "echo KAI_WSL_$(grep -ci microsoft /proc/version)\n",
        )
        .unwrap();
    // Poll in 1 s steps so a first-run prompt (which only appears on a
    // console, never through the pipe preflight above) fails within a
    // second of showing up instead of after the full wait.
    let mut seen = false;
    for _ in 0..60 {
        if emitter.wait_for_output("KAI_WSL_1", 1) {
            seen = true;
            break;
        }
        if wsl_diagnosis(&emitter.get_text()).is_some() {
            break;
        }
    }
    assert!(
        seen,
        "A WSL shell must evaluate commands inside the Linux kernel ({}). Output: {}",
        wsl_diagnosis(&emitter.get_text()).unwrap_or("cause not recognised"),
        emitter.get_text()
    );

    // KAI_TERMINAL must cross into the Linux shell (via WSLENV), or
    // `kai <agent>` refuses to run there. As above, the typed line holds
    // `${KAI_TERMINAL:-unset}`, never the `KAI_ENV_1` marker itself.
    manager
        .write_to_pty(&session.id, "echo KAI_ENV_${KAI_TERMINAL:-unset}\n")
        .unwrap();
    assert!(
        emitter.wait_for_output("KAI_ENV_1", 30),
        "KAI_TERMINAL must reach the WSL shell through WSLENV. Output: {}",
        emitter.get_text()
    );

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 17. Session lifecycle churn never stalls the manager (REL-01)
// ---------------------------------------------------------------------------
/// Sessions exit on their own, are closed explicitly while busy, and are closed
/// while their child is exiting — all at once — while another thread keeps
/// using the manager-wide state. The global sessions lock must never be held
/// across a blocking native close, so no operation may stall for long.
#[test]
fn test_17_lifecycle_churn_does_not_stall_manager() {
    let manager = Arc::new(PtyManager::new());

    #[cfg(target_os = "windows")]
    let (busy_cmd, exit_cmd) = ("ping -n 300 127.0.0.1\r\n", "exit\r\n");
    #[cfg(not(target_os = "windows"))]
    let (busy_cmd, exit_cmd) = ("sleep 300\n", "exit\n");

    let spawn_session = |manager: &PtyManager| {
        let (emitter, _, _) = TestEventEmitter::new();
        manager
            .create_pty(
                Arc::new(emitter),
                PtyCreateOptions {
                    shell_path: default_test_shell(),
                    args: None,
                    cwd: None,
                    cols: 80,
                    rows: 24,
                    env: None,
                },
            )
            .expect("spawn session")
    };

    // Observer: hammers the manager-wide lock and records the worst latency.
    let stop = Arc::new(AtomicBool::new(false));
    let worst_ms = Arc::new(Mutex::new(0u128));
    let observer = {
        let (manager, stop, worst_ms) = (manager.clone(), stop.clone(), worst_ms.clone());
        std::thread::spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let t = Instant::now();
                let _ = manager.list_sessions();
                let _ = manager.resize_pty("no-such-session", 100, 30);
                let ms = t.elapsed().as_millis();
                if let Ok(mut w) = worst_ms.lock() {
                    *w = (*w).max(ms);
                }
                std::thread::sleep(Duration::from_millis(5));
            }
        })
    };

    for _round in 0..3 {
        let busy = spawn_session(&manager);
        let exiting = spawn_session(&manager);
        let racing = spawn_session(&manager);
        let idle = spawn_session(&manager);

        manager.write_to_pty(&busy.id, busy_cmd).unwrap();
        // The child of `exiting` terminates by itself ...
        manager.write_to_pty(&exiting.id, exit_cmd).unwrap();
        // ... while `racing` is closed at about the moment it exits.
        manager.write_to_pty(&racing.id, exit_cmd).unwrap();
        manager.close_pty(&racing.id).unwrap();
        // Resize while others are tearing down.
        manager.resize_pty(&idle.id, 120, 40).unwrap();
        manager.close_pty(&busy.id).unwrap();
        manager.close_pty(&idle.id).unwrap();
        // Closing an already-exited or already-closed session is a no-op.
        manager.close_pty(&exiting.id).unwrap();
        manager.close_pty(&racing.id).unwrap();
    }

    // Every session must be gone from the map shortly after the churn.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !manager.list_sessions().is_empty() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        manager.list_sessions().is_empty(),
        "all churned sessions must be cleaned up"
    );

    stop.store(true, Ordering::SeqCst);
    observer.join().unwrap();
    let worst = *worst_ms.lock().unwrap();
    assert!(
        worst < 2_000,
        "manager-wide operations stalled for {worst} ms during session teardown"
    );
}

// ---------------------------------------------------------------------------
// 18. Running-command detection backs the close confirmation (FUNC-02)
// ---------------------------------------------------------------------------
#[test]
fn test_18_busy_sessions_reports_running_commands_only() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("spawn session");
    let ids = vec![session.id.clone(), "no-such-session".to_string()];

    // Let the prompt settle: an idle shell is not "running something".
    wait_for_shell_ready(|| emitter.get_text());
    assert!(
        manager.busy_sessions(&ids).is_empty(),
        "an idle shell prompt must not be reported as busy"
    );

    // A foreground command makes it busy (and only that session, never an unknown id).
    #[cfg(target_os = "windows")]
    let long_cmd = "ping -n 60 127.0.0.1\r\n";
    #[cfg(not(target_os = "windows"))]
    let long_cmd = "sleep 60\n";
    manager.write_to_pty(&session.id, long_cmd).unwrap();

    let deadline = Instant::now() + Duration::from_secs(15);
    let mut busy = Vec::new();
    while Instant::now() < deadline {
        busy = manager.busy_sessions(&ids);
        if !busy.is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    assert_eq!(
        busy,
        vec![session.id.clone()],
        "a running foreground command must be reported busy"
    );

    // Closing it ends the session; a closed session is never reported busy.
    manager.close_pty(&session.id).unwrap();
    assert!(manager.busy_sessions(&ids).is_empty());
}

// ---------------------------------------------------------------------------
// 19-21. Output flow control (PERF-01 / PERF-02)
// ---------------------------------------------------------------------------

/// Writes `lines` numbered lines (`L0000001 ...` padded to 80 bytes) to a temp file
/// and returns its path.
fn write_numbered_file(tag: &str, lines: usize) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("kai-flow-{tag}-{}.txt", std::process::id()));
    let mut text = String::with_capacity(lines * 82);
    for n in 1..=lines {
        text.push_str(&format!("L{n:07} {}\n", "x".repeat(70)));
    }
    std::fs::write(&path, text).unwrap();
    path
}

/// The command that prints `file` to the terminal.
fn cat_command(file: &std::path::Path) -> String {
    #[cfg(target_os = "windows")]
    return format!("type \"{}\"\r\n", file.display());
    #[cfg(not(target_os = "windows"))]
    return format!("cat '{}'\n", file.display());
}

/// Receives output like the frontend does and (optionally) acknowledges it.
struct FlowEmitter {
    bytes: Arc<std::sync::atomic::AtomicU64>,
    text: Arc<Mutex<String>>,
    exited: Arc<AtomicBool>,
    acks: Option<std::sync::mpsc::Sender<u64>>,
}

impl TerminalEventEmitter for FlowEmitter {
    fn emit_output(&self, payload: PtyOutputPayload) {
        self.bytes
            .fetch_add(payload.data.len() as u64, Ordering::SeqCst);
        if let Ok(mut t) = self.text.lock() {
            t.push_str(&payload.data);
        }
        if let Some(acks) = &self.acks {
            let _ = acks.send(payload.data.len() as u64);
        }
    }
    fn emit_exit(&self, _payload: PtyExitPayload) {
        self.exited.store(true, Ordering::SeqCst);
    }
}

struct FlowSession {
    info: kai::pty::PtySessionInfo,
    bytes: Arc<std::sync::atomic::AtomicU64>,
    text: Arc<Mutex<String>>,
    exited: Arc<AtomicBool>,
    peak_in_flight: Arc<Mutex<u64>>,
}

impl FlowSession {
    /// Waits for the shell's first prompt (see [`wait_for_shell_ready`]).
    fn wait_ready(&self) {
        wait_for_shell_ready(|| self.text.lock().unwrap().clone());
    }
}

/// Starts a shell whose output goes to a simulated frontend. With `ack_delay`, the
/// frontend takes that long per chunk to hand it to the emulator and then
/// acknowledges it; with `None` it never acknowledges (a stalled consumer).
fn start_flow_session(manager: &Arc<PtyManager>, ack_delay: Option<Duration>) -> FlowSession {
    let bytes = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let text = Arc::new(Mutex::new(String::new()));
    let exited = Arc::new(AtomicBool::new(false));
    let peak = Arc::new(Mutex::new(0u64));
    let (tx, rx) = std::sync::mpsc::channel::<u64>();
    let emitter = FlowEmitter {
        bytes: bytes.clone(),
        text: text.clone(),
        exited: exited.clone(),
        acks: ack_delay.map(|_| tx),
    };
    let info = manager
        .create_pty(
            Arc::new(emitter),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 200,
                rows: 50,
                env: None,
            },
        )
        .expect("spawn session");
    if let Some(delay) = ack_delay {
        let (manager, id, peak) = (manager.clone(), info.id.clone(), peak.clone());
        std::thread::spawn(move || {
            while let Ok(n) = rx.recv() {
                if let Some(in_flight) = manager.output_in_flight(&id) {
                    let mut p = peak.lock().unwrap();
                    *p = (*p).max(in_flight);
                }
                std::thread::sleep(delay);
                manager.ack_output(&id, n);
            }
        });
    }
    FlowSession {
        info,
        bytes,
        text,
        exited,
        peak_in_flight: peak,
    }
}

/// Numbers of the `L0000001`-style lines found in `text`, in the order they appear.
fn line_numbers(text: &str) -> Vec<usize> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i + 8 <= bytes.len() {
        if bytes[i] == b'L' && bytes[i + 1..i + 8].iter().all(u8::is_ascii_digit) {
            out.push(text[i + 1..i + 8].parse().unwrap());
            i += 8;
        } else {
            i += 1;
        }
    }
    out
}

#[test]
fn test_19_flood_is_delivered_byte_exact_in_order_with_bounded_in_flight() {
    let manager = Arc::new(PtyManager::new());
    // A consumer far slower than the shell (~1.6 MB/s): without flow control the bytes in flight would pile up.
    let s = start_flow_session(&manager, Some(Duration::from_millis(40)));
    s.wait_ready();

    const LINES: usize = 30_000; // ~2.4 MB: more than twice the 1 MiB high-water mark
    let file = write_numbered_file("exact", LINES);
    manager
        .write_to_pty(&s.info.id, &cat_command(&file))
        .expect("write");

    let last = format!("L{LINES:07}");
    wait_while_progressing(
        "the flood",
        || s.text.lock().unwrap().contains(&last),
        || s.bytes.load(Ordering::SeqCst),
    );
    let got = s.text.lock().unwrap().clone();
    assert!(got.contains(&last), "the last line never arrived");

    // Every line, once, in order: nothing dropped, nothing reordered, nothing duplicated.
    let numbers = line_numbers(&got);
    let found = numbers.iter().filter(|n| **n >= 1 && **n <= LINES).count();
    assert_eq!(found, LINES, "{} lines were lost", LINES - found.min(LINES));
    assert!(
        numbers.windows(2).all(|w| w[0] < w[1]),
        "lines arrived out of order or duplicated"
    );

    // The bound: never more than the high-water mark plus one batch (~98 KiB) in flight.
    let peak = *s.peak_in_flight.lock().unwrap();
    assert!(
        peak <= kai::pty::FLOW_HIGH_WATER_BYTES + 160 * 1024,
        "in flight reached {peak} bytes; flow control did not bound it"
    );
    manager.close_pty(&s.info.id).unwrap();
    let _ = std::fs::remove_file(file);
}

#[test]
fn test_20_stalled_consumer_stops_the_producer_and_close_returns_promptly() {
    let manager = Arc::new(PtyManager::new());
    // A consumer that never acknowledges anything.
    let s = start_flow_session(&manager, None);
    s.wait_ready();

    let file = write_numbered_file("stall", 250_000); // ~20 MB, far above the mark
    manager
        .write_to_pty(&s.info.id, &cat_command(&file))
        .expect("write");

    // The shell is held at the bound instead of being drained into memory. Wait for the output
    // to reach it (however slowly the machine produces it), then check that it stays there:
    // it used to sleep 4 s and compare, which failed on a busy machine still ramping up.
    wait_while_progressing(
        "output reaching the high-water mark",
        || manager.output_in_flight(&s.info.id).unwrap_or(0) >= kai::pty::FLOW_HIGH_WATER_BYTES,
        || s.bytes.load(Ordering::SeqCst),
    );
    let settled = s.bytes.load(Ordering::SeqCst);
    // Long enough for more output to show if it were still flowing; far below the 30 s after
    // which a session with no acknowledgement at all is given its credit back.
    std::thread::sleep(Duration::from_secs(2));
    let later = s.bytes.load(Ordering::SeqCst);
    let ceiling = kai::pty::FLOW_HIGH_WATER_BYTES + 512 * 1024;
    assert!(
        later <= ceiling,
        "{later} bytes reached the stalled frontend (limit {ceiling}): output is not bounded"
    );
    assert_eq!(settled, later, "output must stop, not just slow down");
    assert!(
        manager.output_in_flight(&s.info.id).unwrap() >= kai::pty::FLOW_HIGH_WATER_BYTES,
        "the session should be waiting at the high-water mark"
    );

    // Input still works while the output side is held: writes never depend on draining.
    let t = Instant::now();
    manager
        .write_to_pty(&s.info.id, "\x03")
        .expect("input while paused");
    assert!(
        t.elapsed() < Duration::from_secs(1),
        "input stalled behind output"
    );

    // Closing must not wait for a consumer that will never acknowledge.
    let t = Instant::now();
    manager.close_pty(&s.info.id).unwrap();
    assert!(
        t.elapsed() < Duration::from_secs(2),
        "close_pty took {:?} with a stalled consumer",
        t.elapsed()
    );
    // The shell must actually go away (a reader blocked on a full channel would keep the
    // waiter, and so the process teardown, waiting). Closing on purpose reports no exit event.
    if let Some(pid) = s.info.pid {
        assert!(
            wait_until_dead(pid, 15),
            "the shell of a closed, paused session never went away"
        );
    }
    assert!(
        !s.exited.load(Ordering::SeqCst),
        "an explicit close reports no exit event"
    );
    let _ = std::fs::remove_file(file);
}

#[test]
fn test_21_a_session_that_ends_while_paused_still_reports_its_exit() {
    let manager = Arc::new(PtyManager::new());
    let s = start_flow_session(&manager, None);
    s.wait_ready();

    let file = write_numbered_file("exit", 120_000);
    #[cfg(target_os = "windows")]
    let command = format!("type \"{}\" & exit\r\n", file.display());
    #[cfg(not(target_os = "windows"))]
    let command = format!("cat '{}'; exit\n", file.display());
    manager.write_to_pty(&s.info.id, &command).expect("write");

    // The consumer never acknowledges; the shell is blocked mid-output and so cannot exit.
    // (Waits for the output to reach the bound rather than a fixed 3 s, P2-11.)
    wait_while_progressing(
        "output reaching the high-water mark",
        || manager.output_in_flight(&s.info.id).unwrap_or(0) >= kai::pty::FLOW_HIGH_WATER_BYTES,
        || s.bytes.load(Ordering::SeqCst),
    );
    assert!(s.bytes.load(Ordering::SeqCst) > 0);
    assert!(!s.exited.load(Ordering::SeqCst), "it is blocked on output");

    // The consumer comes back and acknowledges everything it was sent.
    wait_while_progressing(
        "the shell finishing once acknowledged",
        || {
            let in_flight = manager.output_in_flight(&s.info.id).unwrap_or(0);
            manager.ack_output(&s.info.id, in_flight);
            s.exited.load(Ordering::SeqCst)
        },
        || s.bytes.load(Ordering::SeqCst),
    );
    assert!(
        s.exited.load(Ordering::SeqCst),
        "after the consumer resumed, the shell finished and its exit was reported"
    );
    let _ = std::fs::remove_file(file);
}

// ---------------------------------------------------------------------------
// 22. The child process sees the new size (CI-05)
// ---------------------------------------------------------------------------
// `test_05` only checks the size the manager stores. What matters is that the program inside
// the terminal is told: `stty size` (Unix) and `mode con` (Windows console) ask the terminal.
#[test]
fn test_22_the_child_observes_a_resize() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");
    std::thread::sleep(Duration::from_millis(500));

    manager.resize_pty(&session.id, 132, 41).unwrap();
    std::thread::sleep(Duration::from_millis(300));

    #[cfg(not(target_os = "windows"))]
    {
        manager.write_to_pty(&session.id, "stty size\n").unwrap();
        assert!(
            emitter.wait_for_output("41 132", 5),
            "the shell must report the new size, got: {}",
            emitter.get_text()
        );
    }
    #[cfg(target_os = "windows")]
    {
        manager.write_to_pty(&session.id, "mode con\r\n").unwrap();
        let reported = |text: &str| {
            // "    Columns:        132"
            text.lines().any(|l| {
                let l = l.trim();
                l.starts_with("Columns:") && l.trim_start_matches("Columns:").trim() == "132"
            })
        };
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(5) && !reported(&emitter.get_text()) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            reported(&emitter.get_text()),
            "the console must report 132 columns, got: {}",
            emitter.get_text()
        );
    }

    // And back down: the child follows the terminal both ways.
    manager.resize_pty(&session.id, 60, 12).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    #[cfg(not(target_os = "windows"))]
    {
        manager.write_to_pty(&session.id, "stty size\n").unwrap();
        assert!(
            emitter.wait_for_output("12 60", 5),
            "got: {}",
            emitter.get_text()
        );
    }
    #[cfg(target_os = "windows")]
    {
        manager.write_to_pty(&session.id, "mode con\r\n").unwrap();
        let start = Instant::now();
        let narrow = |text: &str| {
            text.lines().any(|l| {
                let l = l.trim();
                l.starts_with("Columns:") && l.trim_start_matches("Columns:").trim() == "60"
            })
        };
        while start.elapsed() < Duration::from_secs(5) && !narrow(&emitter.get_text()) {
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(
            narrow(&emitter.get_text()),
            "the console must report 60 columns, got: {}",
            emitter.get_text()
        );
    }

    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 23. An explicit close reports no exit; a shell that ignores SIGHUP is still ended
// ---------------------------------------------------------------------------
#[test]
fn test_23_explicit_close_emits_no_exit_event() {
    let manager = PtyManager::new();
    let (emitter, _, exited) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");
    std::thread::sleep(Duration::from_millis(500));

    manager.close_pty(&session.id).unwrap();

    // The shell dies and the waiter runs; if it were going to report, it would have by now.
    // (The code a killed child leaves behind, 1 on Windows, reads as a crash.)
    std::thread::sleep(Duration::from_millis(1500));
    assert!(
        !exited.load(Ordering::SeqCst),
        "closing a session on purpose must not produce an exit event"
    );
}

#[test]
fn test_23b_a_shell_that_exits_by_itself_still_reports_its_code() {
    let manager = PtyManager::new();
    let (emitter, _, exited) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");
    std::thread::sleep(Duration::from_millis(500));
    #[cfg(target_os = "windows")]
    manager.write_to_pty(&session.id, "exit 7\r\n").unwrap();
    #[cfg(not(target_os = "windows"))]
    manager.write_to_pty(&session.id, "exit 7\n").unwrap();

    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(10) && !exited.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        exited.load(Ordering::SeqCst),
        "a shell that exits on its own must report it"
    );
    let _ = manager.close_pty(&session.id);
}

#[cfg(unix)]
#[test]
fn test_23c_close_ends_a_shell_that_ignores_sighup() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: Some("/bin/sh".to_string()),
                // The shell ignores SIGHUP and then stays alive: SIGHUP alone cannot end it.
                args: Some(vec![
                    "-c".to_string(),
                    "trap '' HUP; while true; do sleep 1; done".to_string(),
                ]),
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");
    let pid = session.pid.expect("pid");
    std::thread::sleep(Duration::from_millis(500));
    assert!(process_alive(pid));

    manager.close_pty(&session.id).unwrap();

    // The grace period is 500 ms; the shell must be gone shortly after, not at app exit.
    assert!(
        wait_until_dead(pid, 5),
        "a shell that ignores SIGHUP must still be killed after the grace period"
    );
}

// ---------------------------------------------------------------------------
// 24. A prompt consumer receives a whole flood (CI-06), and its throughput (perf tier)
// ---------------------------------------------------------------------------
// Flow control must hold a flooding program back from a SLOW reader, never throttle a prompt one.
// The functional test checks every line arrives through flow control with a prompt consumer. The
// throughput floor is a wall-clock number, so it lives in the perf tier (CI2-07): under machine
// load it failed while nothing was functionally wrong.

/// Floods a prompt consumer with ~2.4 MB of numbered lines; returns (completed, bytes/s, elapsed).
fn flood_prompt_consumer(tag: &str) -> (bool, f64, Duration) {
    let manager = Arc::new(PtyManager::new());
    let s = start_flow_session(&manager, Some(Duration::ZERO));
    s.wait_ready();

    const LINES: usize = 30_000; // ~2.4 MB
    let file = write_numbered_file(tag, LINES);
    let started = Instant::now();
    manager
        .write_to_pty(&s.info.id, &cat_command(&file))
        .expect("write");

    let last = format!("L{LINES:07}");
    // Functional bound only: a stalled flow-control loop stops making progress at all.
    wait_while_progressing(
        "the flood",
        || s.text.lock().unwrap().contains(&last),
        || s.bytes.load(Ordering::SeqCst),
    );
    let elapsed = started.elapsed();
    let completed = s.text.lock().unwrap().contains(&last);
    let rate = s.bytes.load(Ordering::SeqCst) as f64 / elapsed.as_secs_f64();
    manager.close_pty(&s.info.id).unwrap();
    let _ = std::fs::remove_file(file);
    (completed, rate, elapsed)
}

#[test]
fn test_24_a_prompt_consumer_receives_a_whole_flood() {
    let (completed, rate, elapsed) = flood_prompt_consumer("flood");
    println!(
        "flood with a prompt consumer: {rate:.0} bytes/s over {elapsed:?} (not asserted here)"
    );
    assert!(completed, "the flood never completed");
}

/// Perf tier. Measured on the development machine (Windows 11, ConPTY): about 1.3 MB/s. The
/// floor is a fifth of that: it catches flow control, batching or the output path becoming an
/// order of magnitude slower, not noise. Run with `npm run test:perf` (docs/TESTING.md).
#[test]
#[ignore = "perf tier: wall-clock threshold; run with npm run test:perf"]
fn perf_pty_prompt_consumer_flood_throughput() {
    const FLOOR_BYTES_PER_SEC: f64 = 260_000.0;
    let (completed, rate, elapsed) = flood_prompt_consumer("floor");
    assert!(completed, "the flood never completed");
    println!(
        "perf: flood throughput with a prompt consumer: {rate:.0} bytes/s over {elapsed:?} \
         (floor {FLOOR_BYTES_PER_SEC:.0})"
    );
    assert!(
        rate >= FLOOR_BYTES_PER_SEC,
        "throughput fell to {rate:.0} bytes/s (floor {FLOOR_BYTES_PER_SEC:.0}); \
         the output path or flow control has become much slower"
    );
}

// ---------------------------------------------------------------------------
// 25. PowerShell, the default shell on Windows (CI-05: the other tests use cmd.exe there)
// ---------------------------------------------------------------------------
#[cfg(target_os = "windows")]
#[test]
fn test_25_powershell_round_trip_and_resize() {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: Some("powershell.exe".to_string()),
                args: Some(vec!["-NoLogo".to_string(), "-NoProfile".to_string()]),
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PowerShell");

    // A cold PowerShell start (fresh CI runner, .NET not warmed, ARM64) can take well over 20 s;
    // wait for its prompt before typing, so the time limit below is about running a command.
    assert!(
        emitter.wait_for_output("PS ", 120),
        "PowerShell never showed its prompt, got: {}",
        emitter.get_text()
    );

    // Built from parts so the typed command itself never matches.
    manager
        .write_to_pty(&session.id, "Write-Output ('KAI' + 'PS' + (20 + 5))\r")
        .unwrap();
    assert!(
        emitter.wait_for_output("KAIPS25", 20),
        "PowerShell must run a command, got: {}",
        emitter.get_text()
    );

    manager.resize_pty(&session.id, 132, 41).unwrap();
    std::thread::sleep(Duration::from_millis(300));
    manager
        .write_to_pty(
            &session.id,
            "Write-Output ('W=' + $Host.UI.RawUI.WindowSize.Width + ';')\r",
        )
        .unwrap();
    assert!(
        emitter.wait_for_output("W=132;", 10),
        "PowerShell must see the new width, got: {}",
        emitter.get_text()
    );
    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// 26. Every keystroke echoes (functional), and echo latency stays interactive (perf tier)
// ---------------------------------------------------------------------------

/// Types 25 tokens one keystroke run at a time; returns each one's echo time, sorted.
/// Panics if a token never echoes within 5 s (that is a functional failure, not a slow one).
fn keystroke_echo_samples() -> Vec<Duration> {
    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 120,
                rows: 30,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");
    #[cfg(target_os = "windows")]
    let (ready, comment, newline) = ("echo READY%TIME:~0,0%\r\n", "rem", "\r\n");
    #[cfg(not(target_os = "windows"))]
    let (ready, comment, newline) = ("echo READY$((0))\n", ":", "\n");
    manager.write_to_pty(&session.id, ready).unwrap();
    assert!(
        emitter.wait_for_output("READY", 20),
        "shell never started: {}",
        emitter.get_text()
    );
    std::thread::sleep(Duration::from_millis(300));

    let mut samples = Vec::new();
    for i in 0..25 {
        let token = format!("K{i:03}Q");
        let started = Instant::now();
        manager
            .write_to_pty(&session.id, &format!("{comment} {token}"))
            .unwrap();
        while started.elapsed() < Duration::from_secs(5) && !emitter.get_text().contains(&token) {
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(
            emitter.get_text().contains(&token),
            "typed text never echoed: {token}"
        );
        samples.push(started.elapsed());
        manager.write_to_pty(&session.id, newline).unwrap();
        std::thread::sleep(Duration::from_millis(40));
    }
    manager.close_pty(&session.id).unwrap();
    samples.sort();
    samples
}

#[test]
fn test_26_every_keystroke_echoes() {
    let samples = keystroke_echo_samples();
    assert_eq!(samples.len(), 25);
    println!(
        "keystroke echo latency: median {:?}, worst {:?} (not asserted here)",
        samples[samples.len() / 2],
        samples[samples.len() - 1]
    );
}

/// Perf tier (CI-06 / CI2-07). Measured on a Windows desktop: median 8 ms, worst 20 ms. The
/// limits are far above that: they catch a stalled reader or a batching delay on the output
/// path, not noise. Run with `npm run test:perf` (docs/TESTING.md).
#[test]
#[ignore = "perf tier: wall-clock threshold; run with npm run test:perf"]
fn perf_pty_keystroke_echo_latency() {
    const MEDIAN_LIMIT: Duration = Duration::from_millis(150);
    const WORST_LIMIT: Duration = Duration::from_millis(1500);
    let samples = keystroke_echo_samples();
    let median = samples[samples.len() / 2];
    let worst = *samples.last().unwrap();
    println!(
        "perf: keystroke echo latency: median {median:?} (limit {MEDIAN_LIMIT:?}), worst {worst:?} \
         (limit {WORST_LIMIT:?}) over {} keystroke runs",
        samples.len()
    );
    assert!(
        median <= MEDIAN_LIMIT,
        "median echo latency {median:?} is over {MEDIAN_LIMIT:?}"
    );
    assert!(
        worst <= WORST_LIMIT,
        "worst echo latency {worst:?} is over {WORST_LIMIT:?}"
    );
}

// ---------------------------------------------------------------------------
// Running-work protection (REL2-01/02/03): what a real shell is doing, as the
// policy sees it. An idle prompt is idle, a command is running work, and a
// closed session is gone (nothing left to protect).
// ---------------------------------------------------------------------------
#[test]
fn test_running_work_report_follows_a_real_command() {
    use kai::running_work::WorkReport;

    let manager = PtyManager::new();
    let (emitter, _, _) = TestEventEmitter::new();
    let session = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 80,
                rows: 24,
                env: None,
            },
        )
        .expect("Failed to spawn PTY session");
    let ids = vec![session.id.clone()];
    let wait_for = |what: &str, ok: &dyn Fn(&WorkReport) -> bool, secs: u64| {
        let start = Instant::now();
        loop {
            let report = manager.work_report(Some(&ids));
            if ok(&report) {
                return report;
            }
            assert!(
                start.elapsed() < Duration::from_secs(secs),
                "never became {what}: last report {report:?}; output: {}",
                emitter.get_text()
            );
            std::thread::sleep(Duration::from_millis(100));
        }
    };

    // At its prompt the shell is idle: nothing to protect, and never "unknown".
    wait_for_shell_ready(|| emitter.get_text());
    let idle = wait_for("idle", &|r| r.sessions == 1 && !r.at_risk(), 90);
    assert!(idle.unknown.is_empty());

    #[cfg(not(target_os = "windows"))]
    let long_cmd = "sleep 3\n";
    #[cfg(target_os = "windows")]
    let long_cmd = "ping -n 4 127.0.0.1 >nul\r\n";
    manager.write_to_pty(&session.id, long_cmd).unwrap();

    // While the command runs, the session is running work, in the full report too.
    wait_for("running", &|r| r.running == ids, 10);
    assert!(manager.work_report(None).running.contains(&session.id));

    // When it finishes, the session is idle again (state is re-evaluated, not cached).
    wait_for("idle again", &|r| r.sessions == 1 && !r.at_risk(), 20);

    // A closed session cannot lose any work.
    manager.close_pty(&session.id).unwrap();
    assert_eq!(manager.work_report(Some(&ids)), WorkReport::default());
}

// ---------------------------------------------------------------------------
// Running-work protection, R1: work the shell does in its own process. No child process
// shows it (a cmd built-in loop, a PowerShell cmdlet, everything inside `wsl.exe`), so the
// prompt markers Kai's shell integration draws decide: a command submitted after the last
// prompt is running until the next prompt appears.
// ---------------------------------------------------------------------------

/// Spawns `shell` (`args`, `env`) and waits for its first prompt.
fn spawn_shell(
    manager: &PtyManager,
    shell: &str,
    args: Option<Vec<String>>,
    env: Option<HashMap<String, String>>,
) -> (kai::pty::PtySessionInfo, TestEventEmitter) {
    let (emitter, _, _) = TestEventEmitter::new();
    let info = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: Some(shell.to_string()),
                args,
                cwd: None,
                cols: 120,
                rows: 30,
                env,
            },
        )
        .unwrap_or_else(|e| panic!("could not start {shell}: {e:?}"));
    (info, emitter)
}

/// Waits for the prompt marker itself (a shell that is expected to have Kai's integration).
fn wait_for_marker(emitter: &TestEventEmitter) {
    wait_while_progressing(
        "the first prompt marker",
        || emitter.get_text().contains(PROMPT_MARKER),
        || emitter.get_text().len() as u64,
    );
}

/// How far the output a test sees may trail the session state (see `assert_running_until_done`).
/// Far above the real lag (a few ms) for busy machines, and well below the length of the work
/// under test, so a session that turns idle mid-work still fails.
const OUTPUT_LAG_LIMIT: Duration = Duration::from_millis(500);

/// Runs `command` (which prints `start` before its in-process work and `done` after it) and
/// checks that the session is running work the whole time in between, then idle again.
/// `start` and `done` must not appear in the echo of the typed command itself.
fn assert_running_until_done(
    manager: &PtyManager,
    emitter: &TestEventEmitter,
    id: &str,
    command: &str,
    start: &str,
    done: &str,
) {
    let ids = vec![id.to_string()];
    let report = || manager.work_report(Some(&ids));
    wait_until("idle at the prompt", || {
        let r = report();
        r.sessions == 1 && !r.at_risk()
    });
    manager.write_to_pty(id, command).unwrap();
    wait_while_progressing(
        "the command starting",
        || emitter.get_text().contains(start),
        || emitter.get_text().len() as u64,
    );
    // From here until `done`, the shell is busy in its own process: no child to see.
    let mut seen_running = 0;
    while !emitter.get_text().contains(done) {
        let r = report();
        if emitter.get_text().contains(done) {
            break; // finished between the two reads
        }
        if r.running != ids {
            // The reader thread acts on the closing prompt marker at once, while the output
            // thread still holds the same bytes for a few ms to batch them: a session that just
            // finished reads as idle slightly before `done` shows up here. That is correct only
            // if `done` is already on its way; idle in the middle of the work is the bug.
            let idle_at = Instant::now();
            while !emitter.get_text().contains(done) {
                assert!(
                    idle_at.elapsed() < OUTPUT_LAG_LIMIT,
                    "in-process work must be running work, got {r:?}; output: {:?}",
                    emitter.get_text()
                );
                std::thread::sleep(Duration::from_millis(1));
            }
            break;
        }
        seen_running += 1;
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        seen_running > 0,
        "the command finished before it could be checked; make it longer"
    );
    // Back at the prompt: idle again (the next prompt marker ends it).
    wait_until("idle after the command", || {
        let r = report();
        r.sessions == 1 && !r.at_risk()
    });
}

#[cfg(target_os = "windows")]
#[test]
fn test_running_work_sees_cmd_builtins_and_children() {
    let manager = PtyManager::new();
    let shell = default_test_shell().unwrap();
    let (session, emitter) = spawn_shell(&manager, &shell, None, None);
    wait_for_marker(&emitter);
    // A built-in loop runs inside cmd.exe itself; its last round prints the end word. `^`
    // keeps the words whole in the output only, not in cmd's echo of the typed line.
    assert_running_until_done(
        &manager,
        &emitter,
        &session.id,
        "echo R1_^START & for /l %i in (1,1,2000000) do @if %i==2000000 echo R1_^DONE\r\n",
        "R1_START",
        "R1_DONE",
    );
    // A child process (`ping`) is running work too, then idle again.
    assert_running_until_done(
        &manager,
        &emitter,
        &session.id,
        "echo R1_^PING & ping -n 4 127.0.0.1 >nul & echo R1_^PONG\r\n",
        "R1_PING",
        "R1_PONG",
    );
    manager.close_pty(&session.id).unwrap();
}

#[cfg(target_os = "windows")]
#[test]
fn test_running_work_sees_powershell_cmdlets() {
    // Windows PowerShell 5.1 is part of every supported Windows; a machine without it is a
    // broken test machine, not a reason to pass.
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| "C:\\Windows".to_string());
    let powershell = format!("{root}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert!(
        Path::new(&powershell).is_file(),
        "test prerequisite missing: {powershell}"
    );
    let manager = PtyManager::new();
    let (session, emitter) = spawn_shell(&manager, &powershell, Some(vec!["-NoLogo".into()]), None);
    wait_for_marker(&emitter);
    // `Start-Sleep` is a cmdlet: it runs inside powershell.exe, with no child process.
    assert_running_until_done(
        &manager,
        &emitter,
        &session.id,
        "Write-Output ('R1_' + 'SLEEPING'); Start-Sleep -Seconds 5; Write-Output ('R1_' + 'AWAKE')\r",
        "R1_SLEEPING",
        "R1_AWAKE",
    );
    manager.close_pty(&session.id).unwrap();
}

#[cfg(target_os = "windows")]
#[test]
fn test_a_windows_shell_without_prompt_markers_is_unknown_never_idle() {
    // A caller-supplied PROMPT replaces Kai's integration (the same as a shell Kai cannot
    // instrument): no markers ever appear. The process check would call it idle, but it cannot
    // see in-process work, so the state is unknown, protected like running work.
    let manager = PtyManager::new();
    let shell = default_test_shell().unwrap();
    let env = HashMap::from([("PROMPT".to_string(), "$P$G".to_string())]);
    let (session, emitter) = spawn_shell(&manager, &shell, None, Some(env));
    wait_for_shell_ready(|| emitter.get_text());
    assert!(
        !emitter.get_text().contains(PROMPT_MARKER),
        "this shell must have no integration"
    );
    let ids = vec![session.id.clone()];
    let report = manager.work_report(Some(&ids));
    assert_eq!(report.unknown, ids, "no markers: unknown, got {report:?}");
    assert!(report.running.is_empty());
    manager.close_pty(&session.id).unwrap();
}

#[cfg(unix)]
#[test]
fn test_running_work_sees_a_bash_builtin_loop() {
    // `--norc`: the user's own rc file cannot replace Kai's PROMPT_COMMAND in this test.
    assert!(
        Path::new("/bin/bash").is_file(),
        "test prerequisite missing: /bin/bash"
    );
    let manager = PtyManager::new();
    let (session, emitter) = spawn_shell(
        &manager,
        "/bin/bash",
        Some(vec!["--norc".into(), "--noprofile".into()]),
        None,
    );
    wait_for_marker(&emitter);
    // A loop of builtins keeps bash itself in the foreground: the foreground check alone
    // says idle.
    assert_running_until_done(
        &manager,
        &emitter,
        &session.id,
        "echo R1_''START; i=0; while [ $i -lt 2000000 ]; do i=$((i+1)); done; echo R1_''DONE\n",
        "R1_START",
        "R1_DONE",
    );
    manager.close_pty(&session.id).unwrap();
}

// ---------------------------------------------------------------------------
// Webview reload (REL2-04): a window's page reloading never ends its terminals.
// The backend detaches the window's sessions (output held, nothing emitted to the
// page that is gone), the new page takes them exactly once and attaches to each
// with `handoff_finish`, and sessions nobody attaches to still end with their
// window or the app.
// ---------------------------------------------------------------------------

fn spawn_in(manager: &PtyManager, owner: &str) -> (kai::pty::PtySessionInfo, TestEventEmitter) {
    let (emitter, _, _) = TestEventEmitter::new();
    let info = manager
        .create_pty(
            Arc::new(emitter.clone()),
            PtyCreateOptions {
                shell_path: default_test_shell(),
                args: None,
                cwd: None,
                cols: 100,
                rows: 30,
                env: None,
            },
        )
        .expect("spawn session");
    manager.set_owner(&info.id, owner);
    (info, emitter)
}

fn line(cmd: &str) -> String {
    #[cfg(target_os = "windows")]
    return format!("{cmd}\r\n");
    #[cfg(not(target_os = "windows"))]
    return format!("{cmd}\n");
}

/// Collects what a detached session prints until `marker` shows up: each peek releases the
/// hold and starts it again at once (`handoff_begin` holds from that moment on).
fn collect_held_until(manager: &PtyManager, id: &str, marker: &str, secs: u64) -> String {
    let deadline = Instant::now() + Duration::from_secs(secs);
    let mut seen = String::new();
    while Instant::now() < deadline && !seen.contains(marker) {
        std::thread::sleep(Duration::from_millis(300));
        seen.push_str(&manager.handoff_finish(id).data.concat());
        let _ = manager.handoff_begin(&[id.to_string()]);
    }
    seen
}

#[test]
fn test_27_reload_with_an_idle_terminal_keeps_and_reattaches_it() {
    let manager = PtyManager::new();
    let (info, emitter) = spawn_in(&manager, "main");
    wait_for_shell_ready(|| emitter.get_text()); // its prompt reaches the old page

    assert_eq!(manager.detach_for_reload("main"), 1);
    assert_eq!(manager.detached_count("main"), 1);
    assert_eq!(manager.list_sessions().len(), 1, "the shell keeps running");

    let before = emitter.get_text();
    manager
        .write_to_pty(&info.id, &line("echo RELOAD_IDLE_MARK_27"))
        .unwrap();
    // The command has run once the shell is back at its prompt. Prompt markers are seen while
    // the output is held, so that is visible without releasing anything; a shell without
    // Kai's integration gets a fixed pause instead.
    if before.contains(PROMPT_MARKER) {
        let ids = vec![info.id.clone()];
        wait_until("the echo finishing", || {
            !manager.work_report(Some(&ids)).at_risk()
        });
    } else {
        std::thread::sleep(Duration::from_millis(2000));
    }
    assert_eq!(
        emitter.get_text(),
        before,
        "nothing is sent to a page that is gone"
    );

    let taken = manager.take_detached("main");
    assert_eq!(taken.len(), 1);
    assert_eq!(taken[0].id, info.id);
    assert_eq!((taken[0].cols, taken[0].rows), (100, 30));
    assert!(
        manager.take_detached("main").is_empty(),
        "handed over exactly once (a duplicate mount gets nothing)"
    );

    let seen = collect_held_until(&manager, &info.id, "RELOAD_IDLE_MARK_27", 90);
    assert!(
        seen.contains("RELOAD_IDLE_MARK_27"),
        "output produced during the reload is handed to the new page"
    );
    let released = manager.handoff_finish(&info.id);
    assert!(!released.exited);

    // Live again for the new page.
    manager
        .write_to_pty(&info.id, &line("echo RELOAD_LIVE_MARK_27"))
        .unwrap();
    assert!(emitter.wait_for_output("RELOAD_LIVE_MARK_27", 15));
    manager.close_pty(&info.id).unwrap();
}

#[test]
fn test_28_reload_with_a_running_process_keeps_it_running_and_protected() {
    let manager = PtyManager::new();
    let (info, emitter) = spawn_in(&manager, "main");
    wait_for_shell_ready(|| emitter.get_text());
    #[cfg(not(target_os = "windows"))]
    let long_cmd = "sleep 4; echo RUNNING_DONE_28";
    #[cfg(target_os = "windows")]
    let long_cmd = "ping -n 5 127.0.0.1 >nul & echo RUNNING_DONE_28";
    manager.write_to_pty(&info.id, &line(long_cmd)).unwrap();
    let ids = vec![info.id.clone()];
    let start = Instant::now();
    while manager.work_report(Some(&ids)).running != ids {
        assert!(start.elapsed() < Duration::from_secs(10), "never running");
        std::thread::sleep(Duration::from_millis(100));
    }

    manager.detach_for_reload("main");
    // Still running work: closing the window or quitting would ask first.
    assert!(manager.work_report(None).running.contains(&info.id));
    assert!(manager.work_report_owned_by("main").at_risk());

    assert_eq!(manager.take_detached("main").len(), 1);
    // The command finishes while the new page attaches; its output is kept.
    let seen = collect_held_until(&manager, &info.id, "RUNNING_DONE_28", 20);
    assert!(
        seen.contains("RUNNING_DONE_28"),
        "the command ran to the end: {seen:?}"
    );
    manager.handoff_finish(&info.id);
    manager.close_pty(&info.id).unwrap();
}

#[test]
fn test_29_reload_while_output_is_arriving_loses_and_duplicates_nothing() {
    let manager = Arc::new(PtyManager::new());
    let s = start_flow_session(&manager, Some(Duration::from_millis(1)));
    manager.set_owner(&s.info.id, "main");
    s.wait_ready();

    const LINES: usize = 20_000;
    let file = write_numbered_file("reload", LINES);
    manager
        .write_to_pty(&s.info.id, &cat_command(&file))
        .unwrap();
    // Reload mid-flood.
    wait_while_progressing(
        "the flood starting",
        || s.text.lock().unwrap().contains("L0000500"),
        || s.bytes.load(Ordering::SeqCst),
    );
    assert_eq!(manager.detach_for_reload("main"), 1);
    std::thread::sleep(Duration::from_millis(1500)); // the flood keeps going, held

    assert_eq!(manager.take_detached("main").len(), 1);
    // Stable: nothing is emitted while the session is held.
    let shown_by_old_page = s.text.lock().unwrap().clone();
    let released = manager.handoff_finish(&s.info.id).data.concat();
    let last = format!("L{LINES:07}");
    wait_while_progressing(
        "the last line arriving",
        || released.contains(&last) || s.text.lock().unwrap().contains(&last),
        || s.bytes.load(Ordering::SeqCst),
    );
    let live_after = s.text.lock().unwrap()[shown_by_old_page.len()..].to_string();
    let combined = format!("{shown_by_old_page}{released}{live_after}");
    let numbers = line_numbers(&combined);
    let found = numbers.iter().filter(|n| **n >= 1 && **n <= LINES).count();
    assert_eq!(found, LINES, "lines were lost across the reload");
    assert!(
        numbers.windows(2).all(|w| w[0] < w[1]),
        "lines were reordered or duplicated across the reload"
    );
    manager.close_pty(&s.info.id).unwrap();
    let _ = std::fs::remove_file(file);
}

#[test]
fn test_30_reload_detaches_only_the_reloaded_windows_sessions() {
    let manager = PtyManager::new();
    let (a, a_emitter) = spawn_in(&manager, "main");
    let (b, b_emitter) = spawn_in(&manager, "main");
    let (other, other_emitter) = spawn_in(&manager, "term-2");
    for e in [&a_emitter, &b_emitter, &other_emitter] {
        wait_for_shell_ready(|| e.get_text());
    }

    assert_eq!(manager.detach_for_reload("main"), 2);
    // A second reload before the page attached keeps them (and lists nothing twice).
    assert_eq!(manager.detach_for_reload("main"), 2);
    assert_eq!(manager.detached_count("main"), 2);
    assert_eq!(manager.detached_count("term-2"), 0);

    // The other window carries on live.
    manager
        .write_to_pty(&other.id, &line("echo OTHER_WINDOW_LIVE_30"))
        .unwrap();
    assert!(other_emitter.wait_for_output("OTHER_WINDOW_LIVE_30", 15));

    let mut taken: Vec<String> = manager
        .take_detached("main")
        .into_iter()
        .map(|d| d.id)
        .collect();
    taken.sort();
    let mut expected = vec![a.id.clone(), b.id.clone()];
    expected.sort();
    assert_eq!(taken, expected);
    assert!(manager.take_detached("term-2").is_empty());
    for id in [&a.id, &b.id] {
        manager.handoff_finish(id);
    }
    manager.close_all();
}

#[test]
fn test_31_closed_or_ended_sessions_and_a_page_that_never_attaches() {
    let manager = PtyManager::new();
    let (closed, closed_emitter) = spawn_in(&manager, "main");
    let (ends, ends_emitter) = spawn_in(&manager, "main");
    let (never, never_emitter) = spawn_in(&manager, "main");
    for e in [&closed_emitter, &ends_emitter, &never_emitter] {
        wait_for_shell_ready(|| e.get_text());
    }
    assert_eq!(manager.detach_for_reload("main"), 3);

    // Closed on purpose meanwhile: nothing to attach to.
    manager.close_pty(&closed.id).unwrap();
    // Ends by itself during the reload: kept, so the new page shows it ended.
    manager.write_to_pty(&ends.id, &line("exit 3")).unwrap();
    // Wait for the exit to have been reported (held), not only for the session to be gone: the
    // waiter removes the session first, then flushes the reader and reports the exit, and only
    // then forgets the session's route. Waiting for the session alone raced that report.
    wait_until("the shell exiting and its exit being reported", || {
        manager.get_session_info(&ends.id).is_none()
            && manager.routes().owner_of(&ends.id).is_none()
    });

    let taken: Vec<String> = manager
        .take_detached("main")
        .into_iter()
        .map(|d| d.id)
        .collect();
    assert!(
        !taken.contains(&closed.id),
        "a closed session cannot be reattached"
    );
    assert!(taken.contains(&ends.id));
    assert!(taken.contains(&never.id));
    let ended = manager.handoff_finish(&ends.id);
    assert!(
        ended.exited,
        "the exit that happened during the reload is delivered"
    );
    assert_eq!(ended.exit_code, Some(3));

    // `never` is attached by no page: it stays alive, owned by its window, held.
    let pid = manager
        .get_session_info(&never.id)
        .expect("still alive")
        .pid;
    // Its window closes: the session ends and nothing held is left behind.
    assert_eq!(manager.close_sessions_owned_by("main"), 1);
    manager.forget_detached("main");
    assert!(manager.list_sessions().is_empty());
    assert!(manager.handoff_finish(&never.id).data.is_empty());
    if let Some(pid) = pid {
        assert!(wait_until_dead(pid, 10), "the shell process ended");
    }
}

#[test]
fn test_32_quitting_after_a_reload_ends_every_session() {
    let manager = PtyManager::new();
    let (a, a_emitter) = spawn_in(&manager, "main");
    let (b, b_emitter) = spawn_in(&manager, "term-3");
    for e in [&a_emitter, &b_emitter] {
        wait_for_shell_ready(|| e.get_text());
    }
    manager.detach_for_reload("main");
    manager.detach_for_reload("term-3");
    let pids: Vec<u32> = [&a.id, &b.id]
        .iter()
        .filter_map(|id| manager.get_session_info(id).and_then(|i| i.pid))
        .collect();
    manager.close_all();
    assert!(manager.list_sessions().is_empty());
    for pid in pids {
        assert!(wait_until_dead(pid, 10), "pid {pid} survived the quit");
    }
}
