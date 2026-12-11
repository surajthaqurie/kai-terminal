# Phase 5: Maintainability and Architecture

Branch `phase-1-2-reliability-and-release-integrity`, on top of `57ca8ab` (Phase 3). Committed
as `1fb209b`. (Written while the change was uncommitted; the follow-up audit and fixes are in
`docs/audit/PHASE-6-FINAL-AUDIT-AND-FIXES.md`.)

## Prerequisites checked first

- **No Phase 4 (performance) report or commit exists.** The latest commit is Phase 3 (`57ca8ab`);
  no `PERF2-*` identifiers or Phase 4 report appear anywhere in the repository. `PERF-09-BENCHMARK.md`
  and `PERFORMANCE-AUDIT.md` belong to the first audit (`PERF-09` is commit `f31efdf`). So "preserve
  the Phase 4 performance improvements" could only be checked against the performance work that
  exists (first-audit PERF items and the perf tier below).
- **The second audit's source document is not in the repository.** Its findings are known only
  through the Phase 2 and 3 reports. Of its maintainability items, ARCH2-01 (TerminalView OSC and
  listener extraction) and ARCH2-04 were done in Phase 3, and ARCH2-03 in Phase 1; ARCH2-02 is not
  referenced anywhere. The Phase 5 brief's five findings were therefore re-verified against the code
  as it is now (below), not taken from a document.

## Step 1: audit (before any change)

| Finding | Still relevant? | What the code showed |
|---|---|---|
| TerminalView lifecycle complexity | Yes, partly | 1,439 lines. Output, OSC, keys, cwd, spawn and search were already delegated (Phase 3). Still inline: the ghost-input guard (4 refs spread over `onData`, output and spawn), the typed-line buffer, the WebGL re-attach schedule, the ResizeObserver + font-load refit, and three event listeners with hand-written late-registration cleanup. No test mounted the real component. |
| Application policies in App.tsx | Yes | 897 lines. The shell-switch running-work policy (REL2-01), focus retries, the system close / quit subscriptions, the startup dependency check and the music access rules were inline effects and callbacks, reachable only through `appShell.test.tsx`. |
| MusicPanel responsibilities | Yes | 2,668 lines. Playback, queue and suggestions mixed with: 7 localStorage preferences each with its own try/catch, the resize grips and expand logic, the dim popover with portal placement, four near-identical list-row blocks, 8 copies of the thumbnail URL and 5 copies of the result-to-track mapping. |
| SettingsModal organization | Yes | 1,913 lines. A pure model (presets, search rows, validation, change counting) and the shortcut filter lived in the component file; the font-preset match was written three times; the shortcut editor (~150 lines of markup) was inline. |
| Architecture docs vs implementation | Yes | `ARCHITECTURE.md` described App as "a thin composition root", an outdated TerminalView and CSP, a flat pane layout (it is a split tree), 9 themes (10), removed CLI commands (`code`, `status`, `query`), and claimed "no unauthenticated network listeners"; 14 Rust modules and `kai_read_range` were missing. `DEVELOPMENT.md` gave Node 20 / Rust 1.75 (pins are Node 24.15 / Rust 1.99.0) and the removed `kai code` / `kai status`. |

Other findings from the audit:

- **P5-N1 (latent bug; fixed after approval).** In TerminalView's `onData`, the replies an
  exited agent's terminal queries left behind were meant to be dropped for a short window. The code
  captured `forward = data` *before* reassigning `data` to the stripped text, so the stripped text was
  used only when a stray mouse report was also present; otherwise the replies still reached the shell.
  The refactor first kept this behaviour exactly, pinned by a test. After approval, `filterInput`
  (`src/services/terminalInput.ts`) now forwards the reply-stripped text: a reply on its own inside
  the window is dropped (an input left empty is not written to the PTY), typed text around it is
  kept, and the emulator's modes are reset only for stray reports, as before. Outside the window and
  on the alternate screen replies pass through unchanged. Tests: `terminalInput.test.ts`.
- **Listener cleanup was hand-written in 11 places** (10 in hooks and components, 1 in
  `ptyStreamSubscription.ts`: a `cancelled` flag plus an array of unlisten
  functions, with slightly different handling of late registrations and rejected promises).
- **Rust**: a duplicated bundled-CLI lookup (`lib.rs`), a doc comment attached to the wrong function
  (`shell.rs`), a stale `#[allow(dead_code)]` (`ai_cli.rs`), session metadata built by hand in three
  places (`pty.rs`). Larger items (the 85 `#[cfg(feature = "tauri")]` commands in `lib.rs`, the
  378-line `create_pty`, the two `hide_console` helpers with 11 raw `CREATE_NO_WINDOW` literals) are
  listed under remaining debt, not changed.
- **Dead code**: no uncalled function found in Rust; every Cargo dependency is used. Four PtyManager
  methods are test-only (kept: the tests use them). Five registered commands have no frontend caller
  (already listed in `src-tauri/tests/ipc_uninvoked.json` for a maintainer decision; unchanged).

## What changed

### TerminalView (1,439 → 1,318 lines)
- `src/services/listenerGroup.ts`: one place for "collect unlisten functions, remove late arrivals,
  never leak". Used by `ptyStreamSubscription.ts` and by the 10 places in 8 hooks and components that had
  their own copy (`useSharingStatus`, `useJoinedHosts`, `useCallPause`, `SharedAgentChat`,
  `SharedAgentShare`, `TeamsIntegrationCard`, `MusicPanel` ×2, `MusicPipWindow` ×2), and by the new
  `useSystemCloseRequests`.
- `src/services/terminalInput.ts`: the ghost-input guard (`createGhostInputGuard`: `reset`,
  `filterInput`, `observeOutput`) and the typed-line buffer (`createCommandLineBuffer`). Same
  semantics as the inline code, except the P5-N1 fix (above).
- `gpuRenderer.ts`: `createPaneGpuRenderer` (attach, the re-attach schedule, cancel, reset).
- `terminalFit.ts`: `watchPaneLayout` (one refit per resize burst, refit after web fonts load,
  one stop function).
- Init order, PTY ownership, reattach, output order, resize, search and shortcuts are untouched:
  the component still runs the same steps in the same order; only the bodies moved.

### App.tsx (897 → 752 lines)
Policies moved to hooks, each tested directly in `src/__tests__/appPolicies.test.tsx`:
`useShellSwitch` (REL2-01: in place only when idle; failed check = beside; concurrent picks
ignored; the session changing during the check = beside), `useTerminalFocus`,
`useSystemCloseRequests`, `useStartupDependencyCheck`, and `useMusicPlayer.togglePanelFromUser` /
`command`. Running-work protection, quit handling and window close keep the same guard
(`useCloseGuard`); `windowCloseRequest.test.tsx`'s wiring check now follows App → hook → watcher.

### MusicPanel (2,668 → 2,133 lines)
`musicPanelPrefs.ts` (keys, defaults, limits, safe storage), `useMusicPanelSize.ts` (grips,
expand / restore, saving once per drag), `MusicDimControl.tsx` (button + portalled popover; its open
state stays in the panel because the panel's single Escape owner closes it first), `MusicTrackRow.tsx`
(the four list rows), and `videoThumbnail` / `trackFromVideo` in `musicService.ts`. The playback
engine, the YouTube embed and its messages are untouched. Storage keys are unchanged, so saved
preferences carry over.

### SettingsModal (1,913 → 1,314 lines)
`src/components/settings/settingsModel.ts` (pure: presets, `fontPresetFor` replacing three copies,
search rows and `matchingSettingRows`, shortcut groups and `shortcutsMatching`, change counting,
field validation), `SettingControls.tsx` (`Switch`, `SettingRow`), `ShortcutsSection.tsx`. The form,
validation state, Save (`SettingsService.saveSettings` then `onSaveSettings`), Discard, Reset, Ctrl+S
and Escape layering stay in the dialog. Public exports (`FONT_PRESETS`, `THEME_OPTIONS`,
`EDITOR_PRESETS`, `countChangedSettings`, `settingsFieldErrors`, `SettingsTab`) are re-exported
from `SettingsModal.tsx`.

### Rust (no behaviour change)
`bundled_cli()` helper (`lib.rs`), doc comment moved to `check_host_pty_support` (`shell.rs`),
stale `#[allow(dead_code)]` removed (`ai_cli.rs`), `PtySessionHandle::info()` used by
`get_session_info` and `list_sessions` (`pty.rs`; `create_pty` builds its value before a handle
exists and is unchanged). No change to locking, threading, output order, process lifecycle, window
policy or update verification.

### Docs
`ARCHITECTURE.md` (App, TerminalView, listeners, music, settings, running work, pane tree, themes,
CSP pointer, IPC list marked "selected" with the source of truth, Rust modules incl. updater, MCP
tools, CLI commands, network listeners, a testing-conventions section), `DEVELOPMENT.md`
(toolchain pins, `npm ci`, current CLI commands), `CONTRIBUTING.md` (what `prepush` runs),
`SECURITY.md` (`KAI_MAX_INDEX_FILES`), `MCP.md` (`--watch`).

## Verification (Windows 11, this machine)

| Check | Command | Result |
|---|---|---|
| Typecheck | `npm run typecheck` | clean |
| Format | `npm run format:check` | clean |
| ESLint | `npm run lint:eslint` | clean |
| Vitest (CI mode) | `npm run test:ci` | 270 files (268 passed, 2 skipped); 3,792 tests passed, 0 failed, 42 skipped (after the P5-N1 fix) (Phase 3: 3,716 / 0 / 42); `check-test-run` passed |
| IPC contract | `npm run ipc:contract` | 75 commands, no violations |
| Rust format | `cargo fmt --check` | clean |
| Clippy (no GUI) | `cargo clippy --locked --no-default-features --all-targets -- -D warnings` | clean |
| Clippy (GUI) | `cargo clippy --locked --all-targets -- -D warnings` | clean |
| Rust unit | `cargo test --locked --no-default-features --lib` | 395 passed, 0 failed, 2 ignored |
| PTY integration | `... --test pty_integration_tests` | 35 passed, 0 failed, 4 ignored |
| GUI security | `cargo test --locked --features gui-test --test window_acl --test update_verify --test update_flow --test event_routing --test blocking_pool` | 31 passed (4 + 15 + 5 + 5 + 2), 1 ignored |
| Perf tier | `npm run test:perf` | 14 passed (Vitest 11, Rust 3): keystroke echo median 8.5 ms, flood 1.14 MB/s |
| Input guard micro-benchmark | esbuild bundle of `terminalInput.ts`, Node, outside the repo | 57 ns per key, 192 ns per 200-char paste, 777 ns per 4 KB output chunk |
| E2E | `npm run test:e2e` | **not run**: `tauri-driver` is installed but no `msedgedriver` exists on this machine |

New tests: `listenerGroup` (6), `terminalInput` (14), `terminalViewLifecycle` (7, mounts the real
TerminalView), `appPolicies` (20), `musicPanelParts` (13), `settingsModel` (10), plus behavioural
tests for `watchPaneLayout` (3) and `createPaneGpuRenderer` (3). One source-text test that read
TerminalView's font-load code was replaced by behavioural `watchPaneLayout` tests and a wiring
check. A mutation check (removing `ptyStreams.dispose()` from TerminalView's cleanup) made 2
lifecycle tests fail, as it should.

Performance: the perf tier measures project intelligence, MCP and the backend PTY path, none of which
changed. The frontend paths that changed (input guard, layout watcher, listener group) are not
covered by any benchmark; the micro-benchmark above bounds the input guard's cost at under a
microsecond per event against an 8.5 ms echo latency. Without the E2E run and an in-app measurement,
frontend rendering performance is **not demonstrated** to be unchanged; the code paths are the same
algorithms moved, not rewritten.

## Remaining technical debt
- TerminalView is still 1,318 lines: the spawn / adopt / reattach state machine and the xterm setup
  remain in the component by design (they own React state and refs that order matters for); a
  further split would need a reducer for the launch state, a larger change.
- MusicPanel (2,133 lines) still holds playback, queue, playlist and suggestion logic in one
  component; separating a playback controller hook would touch the YouTube message protocol and
  needs E2E coverage first.
- Rust: `lib.rs` command bodies (85 `cfg(feature = "tauri")` items) could move to a `commands`
  module; `create_pty` (378 lines); `hide_console` duplicated with 11 raw `0x08000000` literals
  (Windows-only, untested here); three commands that block (`ensure_kai_cli_cmd`,
  `set_autostart_enabled`, `launch_update_installer_cmd`) could use the blocking pool.
- `KNOWN_LIMITATIONS.md` ("not yet run on GitHub Actions") and the `ci.yml` E2E comment ("passed on
  18 consecutive runs") read as contradictory; both are accurate (the 18 runs predate Phase 1–3, as
  the Phase 3 report says) but the comment could say so.
