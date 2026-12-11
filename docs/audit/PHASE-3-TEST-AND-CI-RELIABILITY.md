# Phase 3: Test and CI Reliability

Covers CI2-04, CI2-06, CI2-07, CI2-08, CI2-09, CI2-10, ARCH2-01 and ARCH2-04. Date: 2026-12-11. Machine: Windows 11 Pro (x64), Node 24, the repository's Rust toolchain. All changes are **uncommitted** in the working tree on branch `phase-1-2-reliability-and-release-integrity`, on top of commit 5147d92 (Phases 1 and 2).

## Prerequisite: Phases 1 and 2 have not been verified in CI

- Commit 5147d92 (Phases 1 and 2) **is not on `origin/main` and has never run in GitHub Actions.** The 18 green Windows E2E runs cited for CI2-04 (main, 2026-11-27 to 2026-12-07) predate it.
- Phase 2: no verification audit exists; the signing secrets have not been shown to be configured (v0.2.3 was unsigned, `docs/audit/PHASE-2-RELEASE-INTEGRITY.md`); no release has run through the new `release.yml`.
- **Found in this phase:** running the E2E suite on Phase 1's code failed 4 of 12 tests, all from REL2-04 (a reload now keeps the window's shells). Three pre-existing tests and the restore-offer test assumed the old behaviour of reload (finding P3-N1 below). The tests' setup was fixed; one product edge case remains (P3-N1).
- Phase 1 risks still open, out of scope here: WSL activity detection, a shell switch during reattach, `.gitignore` bypass through a parent folder link.

Phase 3 work that depends on Phase 2 (the `updater-interop` release job) is implemented but **needs the real `UPDATE_SIGNING_KEY`** to run.

## Findings addressed

| ID | What was wrong | What changed | Evidence |
| :--- | :--- | :--- | :--- |
| CI2-04 | Windows E2E `continue-on-error`; E2E covered no tear-off, workspace guard, reload or multi-window restore with live sessions | `continue-on-error` removed; 3 new scenarios (reload keeps a running shell; workspace load over running work asks, Cancel keeps it, Confirm ends exactly it; tear-off to a new window and merge back with the same shell); the multi-window restore test updated for REL2-04; macOS limitation documented | 8 local Windows runs (below); runs 7 and 8 consecutively green after the last fix |
| CI2-06 | Tests passed without checking: early `return` when git/node/symlinks/WSL were missing; a dead AI-CLI test; signed-release interop never exercised | Rust: `require_tool` fails with a hint; environment-gated tests `#[ignore = reason]`, CI runs them by exact name and checks `1 passed`. Vitest: `skipWithout`/`skipTestWithout` skip with a reason; `KAI_TEST_REQUIRE` turns a missing prerequisite into a failure in CI; `check-test-run.mjs` lists every skip (`--forbid-skips` for the Windows Job step). Interop test driven by `KAI_TEST_SIGNED_RELEASE_DIR` | Full run lists 42 skips by name and reason; `testTiers.test.ts`, `checkTestRun.test.ts` |
| CI2-07 | Wall-clock thresholds in the functional suite failed under load | Thresholds moved to a perf tier (`perfTest`, `perf_*` ignored), functional assertions kept in place; `npm run test:perf`, weekly `perf.yml` with environment capture. No global timeout raised | Perf tier: 14 passed locally; functional suite no longer has a timing assertion in these tests |
| ARCH2-01 | TerminalView's mount effect held OSC parsing and PTY listener lifetimes inline, untestable | Extracted only those two: `terminalOscHandlers.ts` (Kai signals, folder reports) and `ptyStreamSubscription.ts` (listener lifetime, late-listener disposal). TerminalView 1505 → 1439 lines; nothing else restructured | 17 direct tests (real xterm parser in jsdom; mutation check fails 1 test as expected); 56 existing TerminalView tests pass |
| ARCH2-04 | No check that frontend `invoke` calls match registered commands | `scripts/ipc-contract.mjs`: source of truth is `generate_handler!` (cross-checked with build.rs `APP_COMMANDS`); names, argument keys, required args, uninvoked commands, dynamic calls | 75 registered, 72 calls to 70 commands, 0 violations; 20 tests incl. an invalid frontend command; CLI mutation exits 1 with file:line |
| CI2-08 | Bundled-Node PR opened with `GITHUB_TOKEN` (no CI on it); SHASUMS trusted over HTTPS only | GitHub App installation token (`actions/create-github-app-token` v3.4.0, pinned); workflow token read-only. `SHASUMS256.txt.sig` verified with gpg against 7 committed release keys and pinned primary fingerprints; fail closed | 26 tests (good, bad, swapped, untrusted, expired, unsigned, extra key...); real `fetch-node.mjs` run verified v24.22.3 signed by a pinned releaser |
| CI2-09 | Broad workflow permissions, missing timeouts | Every workflow `contents: read`; write only in `release.yml` `publish` (unchanged); bundled-node writes through the App token only; every job has `timeout-minutes` | `workflowPolicy.test.ts` (enforced for all workflows) |
| CI2-10 | No cargo-deny; unpinned tools; no `--locked`; scripts unlinted; website not built in CI; stale `TAURI_*` | `src-tauri/deny.toml`; cargo-audit 0.23.0 / cargo-deny 0.22.0 / cargo-cyclonedx 0.5.10 pinned; `--locked` on every cargo build/test and `tauri build -- --locked`; ESLint + Prettier for `scripts/*.mjs`; `website` CI job; no `TAURI_*` left; `Cargo.lock` updated to clear 3 serde_json advisories and yanked/unsound crates | `cargo deny check` ok (licence mutation fails it); `cargo audit` 0 vulnerabilities; workflowPolicy tests |

### New finding P3-N1 (Phase 1 edge case, not fixed)

A reload in the short window between a shell being created in the backend and its pane learning the id makes the next page keep that shell in an extra "Recovered" tab and start another shell in the original tab. Nothing is lost; there is one tab too many. The E2E setup reload hit this every few runs. The setup now ends the startup shell first (`endStartupShell`), which is what a clean launch means; the reload test itself reloads only once its command is running. Fix belongs to the reattach protocol (out of scope). Documented in `KNOWN_LIMITATIONS.md`.

**Later fixed:** each pane now gives `create_pty` a spawn token that the backend keeps with the session, and a pane reloaded before it knew its shell's id is matched by that token (`buildReattachSeed`). The E2E setup still ends the startup shell first. See `KNOWN_LIMITATIONS.md`, "Reload while the first shell is still starting".

## Test architecture

- **Functional** (every push): behaviour only. **Perf** (`npm run test:perf`, weekly): wall-clock limits. **Environment-gated**: skip with a reason locally, required in CI via `KAI_TEST_REQUIRE` (ubuntu `git,symlinks,gpg`; macOS `git,symlinks`; Windows `git`) or ignored Rust tests run by exact name with a `1 passed` check. **E2E**: Linux and Windows, blocking.
- Skips are never counted as passes: `check-test-run.mjs` prints and summarises every skip; ignored Rust tests show as ignored.
- Full guide: `docs/TESTING.md`.

## IPC contract verification

Source of truth: `tauri::generate_handler![...]` in `src-tauri/src/lib.rs`, parsed from source; the test also asserts it equals `APP_COMMANDS` in `build.rs` (the ACL list). Frontend parsed with Vite's own `parseAst` (no new dependency). Checks: unregistered command; registered without a function; unknown or missing argument keys (camelCase, or snake_case with `rename_all`); registered but uninvoked (5 listed with reasons in `ipc_uninvoked.json`, stale entries fail); dynamic calls must be local wrappers or annotated. Not covered: argument/return types, per-window permissions (ACL tests).

## CI security improvements

- Least privilege: read-only workflow tokens everywhere; `publish` keeps its existing grants (contents, id-token, attestations); `persist-credentials: false` in bundled-node.
- Bot token: short-lived GitHub App token with `contents: write` + `pull-requests: write` for one step; config check fails with a clear message when not set up.
- Node runtime: OpenPGP verification against committed keys, temporary gpg home, exact key-set check, `--status-fd` parsing, no network key fetch.
- Supply chain: cargo-deny (advisories incl. yanked, licences, sources, wildcards), pinned tool versions, `--locked`.
- Updater interop: `updater-interop` release job proves OpenSSL signatures made with the real key verify in the app's ring code before `publish`; ci.yml does the same with a throwaway key.

## Files changed

85 files: 42 modified (1710 insertions, 816 deletions), 43 new (about 3350 lines incl. fixtures, keys and this report).

- Workflows: `ci.yml`, `release.yml`, `bundled-node.yml`, new `perf.yml`.
- Scripts: new `ipc-contract.mjs`(+`.d.mts`), `verify-node-signature.mjs`(+`.d.mts`), `run-perf-tests.mjs`, `node-release-keys/`; modified `fetch-node.mjs`, `check-test-run.mjs`; Prettier/ESLint fixes in 7 existing scripts.
- Rust: `lib.rs` (`require_tool`), `git.rs`, `pty.rs`, `shared_agent.rs`, `tests/pty_integration_tests.rs`, `tests/update_verify.rs`, `Cargo.lock`, new `deny.toml`, `tests/ipc_uninvoked.json`.
- Frontend: `TerminalView.tsx`; new `services/terminalOscHandlers.ts`, `services/ptyStreamSubscription.ts`.
- Tests: 6 new test files, 1 helper, fixtures; 11 test files modified; E2E `app.e2e.ts`, `windows.e2e.ts`, `webdriver.ts`, `globalSetup.ts`.
- Config/docs: `package.json`, `tools/lint/eslint.config.mjs`, `.gitattributes`, `CONTRIBUTING.md`, `docs/TESTING.md`, `docs/DEPENDENCY_SECURITY.md`, `RELEASE_GUIDE.md`, `KNOWN_LIMITATIONS.md`, `DEVELOPMENT.md`, `TEST_PLAN.md`, this report.

## Test results (local, Windows 11, 2026-12-11)

| Command | Passed | Failed | Skipped / ignored |
| :--- | ---: | ---: | ---: |
| `npm run test:ci` (Vitest, 264 files) | 3716 | 0 | 42 (11 perf tier, 31 environment/platform, each listed) |
| `cargo test --locked --no-default-features --lib` | 395 | 0 | 2 ignored (LFS gate, perf) |
| `cargo test --locked --no-default-features --test pty_integration_tests` | 35 | 0 | 4 ignored (AI CLI, WSL, 2 perf) |
| `cargo test --locked --features gui-test` (5 suites) | 31 | 0 | 1 ignored (signed-release interop) |
| `npm run test:perf` | 14 (11 Vitest, 3 Rust) | 0 | 68 non-perf tests filtered out of the perf files |
| E2E `vitest -c vitest.e2e.config.ts`, final two runs | 12 each | 0 | 2 (output benchmark, needs `KAI_E2E_BENCH=1`) |
| `test_16_wsl_shell_round_trip` (`--ignored --exact`) | 0 | 1 | environment: local Ubuntu distro uninitialised (no default user); test diagnosed it; not a code failure, not verified locally |
| `cargo fmt --check`, clippy (`--no-default-features` and GUI), `tsc --noEmit`, ESLint, `format:check`, IPC contract, `cargo deny check`, `cargo audit`, website build | pass | | |
| actionlint 1.7.12 | pass except SC2016 info at ci.yml:667 (pre-existing) | | |

E2E history this session (each a full suite run): run 1 4 failed (REL2-04 assumptions), run 2 11 failed (my first setup fix read a canvas), run 3 12/12, run 4 1 failed (workspace count), run 5 1 failed (same, first fix insufficient), run 6 12/12, runs 7 and 8 12/12 with the final code.

## CI verification

| Item | Status |
| :--- | :--- |
| Every command in the new/changed steps (tests, `--locked` builds, cargo-deny, website build, perf runner, ignored-test selection and `1 passed` greps, OpenSSL interop with a throwaway key in WSL) | **Verified locally** |
| Any Phase 3 workflow change running on GitHub Actions | **Not verified**: nothing pushed (no instruction to push) |
| Windows E2E blocking | Verified locally (8 runs, last 2 green); previously 18 green CI runs before Phases 1–3 |
| Linux and macOS jobs, Linux E2E under Xvfb, `wsl` job, perf.yml | **Not verified** (needs GitHub Actions) |
| Bundled-Node PR via GitHub App | **Requires repository configuration** (`KAI_BOT_CLIENT_ID`, `KAI_BOT_PRIVATE_KEY`, App installed) |
| `updater-interop` with the real key | **Requires maintainer credentials** (`UPDATE_SIGNING_KEY`) |
| Required status checks / read-only default token | **Requires repository configuration** (`RELEASE_GUIDE.md` 1.6) |
| Git LFS gate test | Not run locally (would change the global git config); runs in ci.yml on Linux |

## Remaining limitations

No macOS GUI E2E (no WKWebView WebDriver); drag-out tear-off gesture not driven; Windows symlink tests may skip on runners; IPC types not checked; 5 uninvoked commands await a decision; P3-N1; workflow changes unrun on GitHub; local WSL test not runnable. Details: `KNOWN_LIMITATIONS.md`, "Test and CI Coverage (Phase 3)".
