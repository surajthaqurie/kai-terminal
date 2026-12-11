# Phase 6: Final Audit and Fixes

Branch `phase-1-2-reliability-and-release-integrity`, on top of `1fb209b` (Phase 5). Date:
2026-12-11. Machine: Windows 11 Pro (x64), Node 24, Rust 1.99.0.

## 1. The final audit (read-only, before any change)

A project-wide audit of `1fb209b` against the Phase 0 findings and the Phase 1-5 reports. The
Phase 0 source document is not in the repository, so its findings were reconstructed from the IDs
used in code and docs. CI2-05, CI2-11 and ARCH2-02 are not described anywhere. **No Phase 4
(performance) work exists**: no report, commit or `PERF2-*` ID.

Verdict at `1fb209b`: **NOT PRODUCTION READY**. The main reasons:

- **Never run in CI.** Phases 1-5 had never run in GitHub Actions: the branch name does not match
  `ci.yml`'s push filter and there was no pull request.
- **No release possible.** A tag release could not run: no signing secrets, and Windows signing
  needed an exportable `.pfx`.
- **Windows work treated as idle.** Running-work protection treated PowerShell cmdlets and scripts,
  cmd built-ins and every command in a WSL shell as idle on Windows, so they could be ended without
  a question.
- **Secrets returned verbatim.** MCP tools returned full file text unredacted: passwords,
  connection strings, JWTs and Bearer tokens passed the content check.

Local evidence at `1fb209b` was otherwise good:

| Check | Result |
|---|---|
| `tsc`, Prettier, ESLint, IPC contract | Clean |
| Vitest | 3,792 passed / 0 failed / 42 skipped |
| Rust lib | 395 passed |
| GUI-feature tests | 31 passed |
| PTY integration | 35/35 alone; 7 flood/flow-control tests failed under machine load (fixed sleeps, P2-11) |

## 2. What was fixed

Four work packages, each in its own worktree, merged here. Every fix has a test that fails when
the bug is put back, unless noted.

### Running work and the PTY lifecycle

**R1: prompt markers.** Shells now draw an invisible prompt marker (`OSC 133;A`) on every prompt:
- PowerShell 5.1/7: a wrapper around the existing prompt function;
- cmd: `PROMPT`;
- bash and Git Bash: `PROMPT_COMMAND`;
- WSL: `PROMPT_COMMAND` passed through `WSLENV`.

The backend tracks, per session, whether a line was submitted since the last marker (`PromptState`
and `combine_activity` in `pty.rs`). A session counts as running if a command was submitted since
the last prompt, or if the OS check says so. On Windows a shell that has never shown a marker is
**unknown, never idle**. Real-shell tests cover:
- a cmd `for /l` loop;
- `ping`;
- PowerShell `Start-Sleep`;
- a shell with no markers (unknown);
- a bash built-in loop (Unix only).

**R2: panes still attaching.** A pane still attaching after a reload or a tab move now reports its
shell to every guard (close, workspace load, shell switch). A tab move waits until the pane has
attached. A pane closed before the attach started ends that shell instead of leaving it orphaned.

**R3: session owner.** `create_pty` inserts the session with its owner under the sessions lock. A
shell that finishes starting after its window closed is ended.

**R4: closing a window.** `close_app_window` takes the acknowledged ids and runs
`running_work::decide`, like `quit_app`. For the last window it checks every session. A refusal
asks again, and the window's saved layout is no longer dropped.

**R5: poisoned locks and reaping.** Poisoned session locks are recovered when closing. `reaped` is
set as soon as `wait()` returns, which closes the pid-reuse window.

**R6: dropped output during a hold.** Output dropped past 8 MB while a reload or move holds it is
now reported (`HandoffRelease.truncated`, plus a visible notice). The replay starts on a line
boundary.

**R7: query replies.** After the agent-finished marker, replies to queries the terminal printed
after that marker pass through. Only stale replies are dropped.

**P3-N1: spawn token.** A reload while a shell is still starting no longer leaves a "Recovered"
tab. The pane's spawn token travels with the session and the reattach seed matches by it.

**P2-11: test timing.** The PTY integration tests wait on progress (prompt marker, output settling)
instead of fixed sleeps. Every assertion is kept.

**Tab-move snapshot budget.** The budget is now measured in JSON bytes, as the backend measures
it, for a full tab of 8 panes. The old budget counted characters for 6 panes, so escape-heavy
screens could exceed the 32 MB window limit and the move was refused.

### MCP, the indexer and sensitive files

**S1: redaction.** Every text that leaves through MCP or the CLI is redacted:
- `kai_read_range`;
- search snippets;
- `kai_get_context` excerpts;
- `kai_plan_task`;
- rule files.

Only secret values are replaced, and line numbers stay right. Results list `redactedLines`. The
redactor runs in linear time: a 512 KB adversarial line that took more than 300 s before now takes
under 0.3 s. `isSensitiveContent` stays the high-confidence "never index" gate.

**S2: credential file names.** More are refused:
- `.env-*`, `.env_*`, `*.env`;
- `wp-config.php`, `.my.cnf`;
- `secrets.*`, `credentials.*`.

**S3: stream suffixes.** NTFS stream suffixes (`:`) and trailing dots or spaces are refused in
requested paths.

**S4: folder links.** Files reached through a folder link are judged by their real path, ignore
rules included, in the walk and in the read re-check.

**S5: verified reads.** `readVerifiedFile` (`src/core/verifiedRead.ts`) refuses a folder link
anywhere between the root and the file. Ignore files, rule files and the freshness rehash read
through it, with the size cap.

**P1: freshness check.** Gated MCP calls no longer rescan everything synchronously. Files are
stat'ed in parallel, and folder listings are reused while the folder's times are unchanged (at most
30 s).

| Files | `ensureFreshIndex` |
|---|---|
| 2.4k | 1,026 ms → 102 ms |
| 10k | 4,361 ms → about 300-480 ms |

**P2: index format.** `index.json` is format 2: compact, streamed, versioned, and the symbol index
is rebuilt on load. Old files are still read.

| Files | Size | Load time |
|---|---|---|
| 10k | 104 MB → 36 MB | 683 ms → 566 ms |

The consistency check no longer parses the index a second time.

**P3: file cap.** `HARD_MAX_TOTAL_FILES` is 30,000 (was 50,000), measured against the 256 MB write
limit. An index that is too large fails with `IndexTooLargeError` and the previous map is kept.

**P4: refresh.** `kai_refresh_index` uses the shared refresh. A one-file edit re-resolves only the
imports it affects.

**P5: watcher.** `--watch` on Linux watches each folder separately, skipping excluded and gitignored
folders (at most 4,096). Elsewhere, events in gitignored folders are ignored.

**P6: small fixes.**
- The excerpt regex escapes the symbol name.
- The LSP PATH probe no longer blocks the event loop.
- A capped scan reports freshness `"partial"`, not `"fresh"`.

### Release and updater

**D1: Windows signing.** Second mode `azure-trusted-signing`, beside `pfx`, chosen by
`WINDOWS_SIGNING_MODE`:
- The preflight validates whichever mode is set.
- The signing client is pinned by SHA-256.
- The signer is pinned (thumbprint or subject).

**D3: release environment.** Every job that receives a signing secret, or `id-token: write`, runs in
the `release` environment. `workflowPolicy.test.ts` enforces this. `RELEASE_GUIDE.md` makes the
environment's protection mandatory.

**D5: compile without secrets.** Compiling (`tauri build --no-bundle`) runs without any secret.
Only the bundle-and-sign step receives the Windows signing secrets, and the certificate is removed
in an `always()` cleanup. `tauri-action` is removed.

**D4: platform signatures.** If the running app has a platform signature, the install helpers
require the same one on the update:
- **Windows:** Authenticode valid, with the same certificate subject.
- **macOS:** `codesign --verify --deep --strict`, the same TeamIdentifier, and `spctl --assess`;
  only then is quarantine cleared.

**D7: N-1 → N test.** `update_flow.rs` updates N-1 to N from a local signed release. Linux runs it
in CI by exact name: signature, version rule, hash, launch gate, and the real AppImage helper
replacing a running copy.

**D8: published tags.** `repoint-tag.sh` refuses to move a tag with a published release.

**D9: smaller items.**
- `.rpm` updates.
- Semver precedence for pre-releases; a stable install is never offered a pre-release. `-rc` tags
  publish as pre-release, not latest.
- Update URLs are validated after percent-decoding.
- The publish step compares every draft asset's SHA-256 with the verified files.
- Artifact names are sanitised.
- Notarization uses an App Store Connect API key first, so no password goes on argv.
- `README.md`, `INSTALL.md` and `RELEASE_GUIDE.md` are corrected.

**M6: npm.** Opt-in npm publishing (`vars.KAI_PUBLISH_NPM`) with provenance, in the `release`
environment.

### Shared Agent, music and windows

**S3 (Shared Agent): handshakes.** Unproven handshakes never evict or displace proven sessions.
They have their own small pool (64 in all, 8 per address). Only proven sessions count toward the
per-PC and global limits.

**Run folders.** Each Shared Agent run uses a private (0700), emptied folder per joined PC, removed
after every run. SECURITY.md said "a new empty folder per run"; resume needs a stable path per PC,
and the doc now says so.

**S6: music relay.** At most 8 connections, with a 5 s limit per connection. `frame-ancestors`
names the app's origins, and messages go only to the validated parent origin, never `"*"`.

**S7: player and navigation.**
- The YouTube iframes are sandboxed: no top navigation, popups or forms.
- A navigation guard on every webview allows only the app's own page (and the dev server in
  development builds).

**S8: capability glob.** The `term-[0-9]*` glob gap is documented and pinned by tests.

**Docs and cleanup.**
- `SECURITY.md` lists all three network listeners.
- `useWindowMerge` uses `createListenerGroup`, which also fixes a leaked listener and a tab lost on
  a fast unmount.

## 3. Verification (merged tree, Windows 11, run one after another)

| Check | Result |
| :--- | :--- |
| `npm run typecheck`, `format:check`, `lint:eslint` | clean |
| `npm run ipc:contract` | 75 commands, no violations |
| `npm run build` + bundle budget | ok (App 172.3 / 180 kB, index 75.5 / 78 kB, all JS 386.3 / 410 kB, CSS 26.3 / 28 kB) |
| `npm run test:ci` | 278 files: **3,946 passed, 0 failed, 51 skipped** (each listed with its reason: perf tier, file symlinks without Developer Mode, platform-only) |
| `cargo fmt --check`; clippy `--no-default-features` and GUI, `-D warnings` | clean |
| `cargo test --no-default-features --lib` | 430 passed, 2 ignored |
| `cargo test --test pty_integration_tests` | 38 passed, 4 ignored; **twice**, the second run alongside another cargo build (the load that broke 7 tests before P2-11) |
| GUI-feature tests (`window_acl`, `update_verify`, `update_flow`, `event_routing`, `blocking_pool`) | 34 passed, 1 ignored |
| E2E | not run (no msedgedriver on this machine) |
| Linux, macOS, ARM64, WSL | not run here; the first CI run of the pull request is the check |

## 4. Still open

**Maintainer-only** (checklist: `RELEASE_GUIDE.md` 5.0):
- whether the private key for `b4bc14a7…` is held;
- Windows signing (pfx or Azure Trusted Signing) and the Apple secrets;
- the protected `release` environment;
- the npm trusted publisher;
- the bundled-Node GitHub App;
- immutable releases, the `v*` tag ruleset, branch protection, required checks and a read-only
  default token.

**Needs CI or real machines:**
- the first CI run of Phases 1-6 on every platform;
- the macOS install helper and DMG on a real Mac;
- Azure signing with a real account;
- `tauri bundle` signing `kai.exe`;
- a real N-1 → N install for msi, NSIS, dmg, deb and rpm;
- OSC 133 passing through on Windows 10 conhost (if it does not, every Windows close asks:
  unknown, never idle);
- the Unix bash real-shell test;
- framing of the music relay from `tauri://localhost` in WKWebView and WebKitGTK.

**Accepted or residual:**
- **Shells without markers.** zsh, fish and other uninstrumented shells keep the OS check on Unix
  and are unknown on Windows/WSL. An rc file that overwrites `PROMPT_COMMAND` loses the marker.
- **Redaction is heuristic.** An unquoted identifier-shaped value in code can stay visible.
- **A folder swap on Windows/macOS.** Swapping a folder to a link and back between two checks is
  not seen.
- **New files on some filesystems.** New files can take up to 30 s to appear on filesystems that do
  not update folder times.
- **The first signed update.** It is installed by v0.2.3 on the Ed25519 check alone, because v0.2.3
  has no platform signature to compare with.
- **OIDC.** Federated credentials for Azure and npm need a separate bundle-only job (follow-up).
- **pfx password.** It is still on signtool's argv.
- **Debt carried over.** `pty.rs` and `lib.rs` size; `create_pty` length; the 5 uninvoked commands
  (`src-tauri/tests/ipc_uninvoked.json`).
