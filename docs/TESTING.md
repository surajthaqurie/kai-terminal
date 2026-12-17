# Testing Kai

How the tests are organised, how to run each kind, and what CI runs (Phase 3: test and CI
reliability). Setup of the toolchain itself: `DEVELOPMENT.md`. Contribution workflow:
`CONTRIBUTING.md`.

## 1. The tiers

| Tier | What | Runs where | Command |
| :--- | :--- | :--- | :--- |
| **Functional** | Unit and integration tests that assert behaviour, never wall-clock time | every push (ci.yml), pre-push, release gate | `npm test`, `npm run test:ci`, `cargo test ...` |
| **Perf** | Wall-clock thresholds (latency, throughput, "under N ms") | weekly and on demand (perf.yml); locally on a quiet machine | `npm run test:perf` |
| **Environment-gated** | Tests that need something not every machine has (git, file symlinks, gpg, WSL, a real AI CLI, Git LFS, signed release files) | CI provides the prerequisite and the test may not skip there | see section 3 |
| **End-to-end** | The built app driven through WebDriver (tauri-driver) | ci.yml `e2e` (Linux and Windows, blocking) | `npm run test:e2e` |

**A skipped test is never a passed test.** Vitest reports skips as skipped; `npm run test:ci`
lists every skipped test with its reason (and writes the list to the GitHub job summary);
ignored Rust tests show as `ignored`. A test that cannot check anything in an environment skips
with a reason; it does not return early and pass.

## 2. Functional tier

```bash
npm test                       # Vitest, everything except perf and live tests
npm run test:ci                # the same, plus: every test file produced results, skips listed
npm run typecheck              # tsc --noEmit (TypeScript 7, strict)
npm run lint:eslint            # ESLint: src, e2e and scripts/*.mjs (needs `npm run lint:install` once)
npm run format:check           # Prettier: src, e2e, scripts/*.mjs
npm run ipc:contract           # IPC contract (section 5), also part of `npm test`

cargo fmt --manifest-path src-tauri/Cargo.toml --check
cargo clippy --locked --no-default-features --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml --lib
cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml --test pty_integration_tests -- --nocapture

# GUI-feature tests (the real Tauri code in Tauri's mock runtime). Need dist/: run `npm run build` first.
cargo clippy --locked --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
cargo test --locked --features gui-test --manifest-path src-tauri/Cargo.toml \
  --test window_acl --test update_verify --test update_flow --test event_routing --test blocking_pool
```

`--locked` builds exactly the committed `Cargo.lock` (CI always uses it). Locally it fails
if `Cargo.toml` changed without the lock; run `cargo update -p <crate>` deliberately.

## 3. Prerequisites and environment-gated tests

### Vitest: `KAI_TEST_REQUIRE`

A test that needs a tool skips with a reason when it is missing (`skipWithout` /
`skipTestWithout` in `src/__tests__/helpers/testTiers.ts`). Where the machine is supposed to have
it, set `KAI_TEST_REQUIRE` (comma separated, or `all`) and the missing prerequisite **fails**
instead:

| Name | Needed by | Provided in CI on |
| :--- | :--- | :--- |
| `git` | githooks, git-backed tests | every runner |
| `symlinks` | symlink-boundary and sensitive-path tests (file links) | Linux, macOS (Windows needs Developer Mode or elevation, so may skip there) |
| `gpg` | Node.js release-signature tests (`nodeSignature.test.ts`) | Linux (required); wherever found otherwise |

```bash
KAI_TEST_REQUIRE=git,symlinks npm test     # fail instead of skipping on this machine
```

Platform-only tests (Windows Job Objects on Linux, Unix signals on Windows) are skipped by
platform checks, not by this mechanism; the skip list shows them with their reason.

### Rust: `require_tool` and `#[ignore]`

- Tests that need `git` or `node` call `test_support::require_tool("git")` and **fail** with an
  install hint when the tool is missing (they used to return early and pass).
- Tests that need something CI cannot always provide are `#[ignore = "<what it needs>"]`. They
  show as ignored in a normal run and are run on purpose:

| Test | Needs | Run with | CI |
| :--- | :--- | :--- | :--- |
| `git::tests::test_repo_cannot_hijack_trusted_lfs_process_filter` | Git LFS in the global git config (`git lfs install --skip-repo`) | `cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml --lib -- --ignored --exact git::tests::test_repo_cannot_hijack_trusted_lfs_process_filter` | ci.yml, Linux |
| `test_13_real_ai_cli_compatibility` | a real AI CLI on PATH (`agy`, `claude`, `gemini`, `codex`) | `cargo test ... --test pty_integration_tests -- --ignored --exact test_13_real_ai_cli_compatibility` | not run (no AI CLI on runners) |
| `test_16_wsl_shell_round_trip` | Windows with a WSL distribution | `cargo test ... --test pty_integration_tests -- --ignored --exact test_16_wsl_shell_round_trip` | ci.yml `wsl` job |
| `verifies_the_openssl_signed_release_files` (update_verify) | `KAI_TEST_SIGNED_RELEASE_DIR`: output of `scripts/sign-release-checksums.sh` | `RELEASE_GUIDE.md` section 1.3 | ci.yml (throwaway key), release.yml `updater-interop` (real key) |
| `updates_n_minus_1_to_n_from_a_signed_local_release` (update_flow, Linux) | `KAI_TEST_UPDATE_FIXTURE_DIR` (a `kai_<version>_amd64.AppImage` stand-in with the `SHA256SUMS`/`.sig` that `scripts/sign-release-checksums.sh` wrote for it) and `KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE` | the ci.yml step "Updater end to end" shows the commands | ci.yml, Linux (throwaway key) |
| `perf_*` | a quiet machine (perf tier) | `npm run test:perf` | perf.yml |

Every CI step that selects an ignored test by name also checks the output says `1 passed`:
cargo reports success when a filter matches nothing, so a renamed test cannot pass silently.

The signed-release test reads:
- `KAI_TEST_SIGNED_RELEASE_DIR` (required): folder with `SHA256SUMS` and `SHA256SUMS.sig`;
- `KAI_TEST_SIGNED_RELEASE_FILE` (optional): which listed installer to check (default: the first);
- `KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE` (optional): 64 hex characters; default is the key
  compiled into the app.

## 4. Perf tier

Wall-clock assertions failed in the functional suite on a loaded machine while nothing was
wrong (Phase 0, CI2-07), so they were moved, not loosened: the functional assertions of the same
code stay in the normal suite, and the thresholds run here.

```bash
npm run test:perf                    # Vitest [perf] tests, then the Rust perf_* tests, one at a time
npm run test:perf -- --js-only       # same as npm run bench:perf
npm run test:perf -- --rust-only
```

- Vitest perf tests are written with `perfTest(...)` (or a `describe.runIf(PERF_TIER)`), their
  names start with `[perf]`, and they run only with `KAI_PERF_TESTS=1` (the script sets it). In a
  normal run they are reported as skipped.
- Rust perf tests are named `perf_*` and `#[ignore]`d.
- Results: `test-results/perf/` holds `environment.json` (CPU, cores, memory, OS, load), Vitest's
  report, `vitest-perf.jsonl` (one line per measurement with its limit) and the Rust logs. Compare
  numbers only between runs on the same machine.
- The limits are ceilings that catch a pathology (an unbounded scan, a quadratic loop), not
  benchmarks. Benchmarks with methodology: `docs/PERF_STEP9.md`, `docs/audit/PERF-09-BENCHMARK.md`.

Current perf tests: Step 9 matrix (`scripts/bench/step9.perf.test.ts`), symbol extraction per
language shape (< 1.5 s), context retrieval per benchmark task (< 500 ms), parallel LSP probing
(< 3/4 of a serial run), large-repo git change listing (< 8 s), PTY prompt-consumer flood
throughput (> 260 kB/s) and keystroke echo latency (median < 150 ms, worst < 1.5 s).

## 5. IPC contract (ARCH2-04)

`scripts/ipc-contract.mjs` checks every `invoke(...)` in the frontend against the commands the
backend **registers** (`tauri::generate_handler![...]` in `src-tauri/src/lib.rs`, the same list
`build.rs` declares for the ACL; `tauriCapabilities.test.ts` keeps those two equal). No list of
command names is maintained by hand.

It fails when:
- the frontend invokes a command that is not registered (a typo, or a command removed from Rust);
- a registered command has no `#[tauri::command]` function;
- a literal argument object sends a key the command does not take (Tauri drops unknown keys
  silently, so a misspelt optional argument just becomes `None`), or omits a required one. Keys
  are compared in Tauri's camelCase form, or snake_case where the command says
  `rename_all = "snake_case"`;
- a registered command is invoked by nothing, unless `src-tauri/tests/ipc_uninvoked.json` lists
  it with a reason (and that list fails on a stale entry);
- a call's command is not a string literal and not explained. A module-local wrapper
  (`call(command, args)` that passes its parameter to `invoke`) is followed within its file; any
  other dynamic call needs a comment on the line above: `// ipc-commands: name_a, name_b`.

The frontend is parsed with Vite's own parser (`parseAst`), so no regular expression reads the
source and no dependency was added. `src/__tests__/ipcContract.test.ts` runs it on the
repository and proves each failure mode on fixtures (including a frontend call to a command
that does not exist, and a command removed from the backend).

Not covered: argument *types* and return types (no type information crosses the boundary; a
generator such as tauri-specta would be needed), and which window may call what (that is the
ACL, tested by `window_acl.rs` and `tauriCapabilities.test.ts`).

## 6. End-to-end tests

The built app, a real shell and real keystrokes, through `tauri-driver` (WebDriver).
`e2e/globalSetup.ts` explains the isolation (own identifier and profile, throwaway home).

```bash
# Once: tauri-driver (and on Windows an msedgedriver matching the installed WebView2,
# see the e2e job in .github/workflows/ci.yml for the download and its signature check)
cargo install tauri-driver --version 2.1.0 --locked
# Build the app under test (its own identifier and target folder)
CARGO_TARGET_DIR=target/e2e npx tauri build --debug --no-bundle --config src-tauri/tauri.e2e.conf.json -- --locked
# Run (Linux: under Xvfb, `xvfb-run -a -s "-screen 0 1920x1080x24" npm run test:e2e`)
KAI_E2E_NATIVE_DRIVER=/path/to/msedgedriver.exe npm run test:e2e
```

Scenarios: a command runs; new tab; split; find; command palette; CSP (WebAssembly allowed,
eval blocked); Code Mode signal; a failed shell keeps its pane and restarts; **a page reload
keeps a running shell** (its output carries on, same backend session); **loading a workspace
over running work asks first, Cancel keeps it running, Confirm ends exactly it**; extra windows
saved and offered again; **tab tear-off to a new window and merge back, with the same shell
throughout**. `e2e/output.bench.e2e.ts` is a throughput benchmark, run only with
`KAI_E2E_BENCH=1`.

CI runs the suite on Linux (WebKitWebDriver under Xvfb) and Windows (msedgedriver), both
blocking. **macOS has no end-to-end GUI coverage:** Apple ships no WebDriver for WKWebView, so
tauri-driver cannot drive the app there (`KNOWN_LIMITATIONS.md`).

## 7. What CI runs

| Workflow | Trigger | Jobs |
| :--- | :--- | :--- |
| `ci.yml` | push to main / master / `feature/**`, PRs, manual | `matrix-test-and-build` (6 runners: functional tier, PTY tests, GUI-feature tests, LFS and updater-interop on Linux), `e2e` (Linux, Windows), `lint` (ESLint, Prettier, IPC contract), `dependency-security` (npm audit, cargo-audit 0.23.0, cargo-deny 0.22.0), `website`, `linux-packages`, `wsl` |
| `perf.yml` | weekly, manual | perf tier on Linux, Windows, macOS; numbers uploaded |
| `release.yml` | `v*.*.*` tag, manual | preflight, gate, build, smoke, `updater-interop`, publish (`RELEASE_GUIDE.md`) |
| `bundled-node.yml` | weekly, manual | bump the bundled Node.js, PR via GitHub App |

Policy enforced by `src/__tests__/workflowPolicy.test.ts`: read-only workflow token, write
access only in `release.yml` `publish`, a timeout on every job, `--locked` on every cargo
build/test, pinned tool versions, no `TAURI_*` signing variables, ignored-test steps that prove
a test ran. `workflowPinning.test.ts`: every action pinned to a commit, one Rust version.
