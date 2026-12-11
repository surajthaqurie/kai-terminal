# Test Plan & Verification Matrix

This document outlines the testing strategy, test plan execution matrix, and verification commands for Kai Terminal.

> **Current test organisation (Phase 3):** `docs/TESTING.md` is the maintained guide: test tiers
> (functional, perf, environment-gated, end-to-end), prerequisites, and what CI runs. The test
> counts quoted below are historical.

---

## 1. Testing Methodology

The test suite is divided into three verification layers:

1. **Frontend Unit Tests (`src/__tests__/`):** Tests React UI components, shortcut registry, split-pane layout algorithms, and workspace storage handling using Vitest.
2. **Rust Backend Unit Tests (`src-tauri/src/`):** Tests shell path detection, Windows version gate checks, chunked byte writes, and AI CLI status checking logic using standard Rust unit tests.
3. **Real PTY Integration Tests (`src-tauri/tests/pty_integration_tests.rs`):** Tests real pseudo-terminal master/slave spawning (`openpty` on Unix, ConPTY on Windows) against live system shell processes.

---

## 2. PTY Integration Test Matrix

The real PTY integration suite covers 15 scenarios:

| # | Test Scenario | Description | Automated Test Target | Status |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **PTY Startup** | Verify process spawning for standard system shells | `test_01_pty_creation_and_shell_startup` | **Passed** |
| **2** | **Session Environment** | Verify persistence of shell variables across input streams | `test_02_persistent_shell_variables` | **Passed** |
| **3** | **I/O Correctness** | Verify special character handling and multiline output | `test_03_input_output_correctness` | **Passed** |
| **4** | **ANSI & Unicode** | Verify 24-bit RGB color rendering and UTF-8 multi-byte characters | `test_04_ansi_colors_and_unicode` | **Passed** |
| **5** | **Window Resizing** | Verify terminal grid column/row dimension updates | `test_05_terminal_resizing` | **Passed** |
| **6** | **Subshell Processes** | Verify execution of background loops and subshells | `test_06_long_running_interactive_processes` | **Passed** |
| **7** | **Signal Handling** | Verify `Ctrl+C` interrupt (`\x03`) and `EOF` (`\x04`) signals | `test_07_ctrl_c_and_supported_signals` | **Passed** |
| **8** | **High-Volume Output** | Verify output streaming under continuous high-volume data | `test_08_high_volume_output_and_memory` | **Passed** |
| **9** | **Error Fallbacks** | Verify error handling for invalid shell paths or missing directories | `test_09_invalid_shells_and_working_directories` | **Passed** |
| **10** | **Concurrent Sessions** | Verify 8 simultaneous active PTY sessions operating independently | `test_10_multiple_simultaneous_sessions` | **Passed** |
| **11** | **Process Reaping** | Verify PID tracking and cleanup when process exits | `test_11_child_process_cleanup` | **Passed** |
| **12** | **Shutdown Safety** | Verify clean session termination on window close | `test_12_application_startup_and_shutdown` | **Passed** |
| **13** | **AI Tool Contract** | Verify PTY compatibility when launching interactive AI CLIs | `test_13_real_ai_cli_compatibility` | **Passed** |
| **13a** | **Executable Discovery** | Verify PATH/PATHEXT binary resolution hermetically on every OS (no AI CLI needed) | `test_13a_cli_candidate_path_probe` | **Passed** |
| **14** | **Exit Cleanup** | Verify `exit` terminates the session and emits cleanup | `test_14_exit_command_terminates_session` | **Passed** |

---

## 3. Project Intelligence & MCP Verification Matrix

The intelligence test suite covers comprehensive automated scenarios within the full Vitest run of 94 test files (1398 passed, 8 skipped, 1 failed on 2026-10-29 on a Windows machine without file-symlink privileges; the skips are tests gated on the environment, such as POSIX file modes or having a `git` binary, and the one failure is `desktopEntryLaunch.test.ts`, which creates a file symlink):

| # | Test Area | Description | Automated Target | Status |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Token Estimation** | Bounded heuristic estimation distinguishing estimates from measurements (`isEstimate`) | `intelligence.test.ts` | **Passed** |
| **2** | **Budget Bounding** | Strict text truncation to fit token budget bounds with two-pass enforcement | `intelligence.test.ts` | **Passed** |
| **3** | **Task Classification** | Deterministic rule matching for 8 categories (`explain`, `implement`, `debug`, etc.) | `intelligence.test.ts` | **Passed** |
| **4** | **Classifier Fallback** | Uncertain queries safely categorized as `unknown` with low confidence | `intelligence.test.ts` | **Passed** |
| **5** | **Caller Override** | Caller or agent explicitly overrides classification with 100% confidence | `intelligence.test.ts` | **Passed** |
| **6** | **Task Preservation** | User original task is preserved verbatim without rewriting across all templates | `intelligence.test.ts` | **Passed** |
| **7** | **Skill Matching** | On-demand skill selection based on category, language, and keywords | `intelligence.test.ts` | **Passed** |
| **8** | **Skill Safety** | Strict size bounding and non-execution of skill content | `intelligence.test.ts` | **Passed** |
| **9** | **MCP Handshake** | Valid `initialize` JSON-RPC response with protocol version and server info | `mcp_security.test.ts` | **Passed** |
| **10** | **MCP Tool Discovery**| `tools/list` exposes project intelligence and workflow tools with valid JSON schemas | `mcp_security.test.ts` | **Passed** |
| **11** | **MCP Argument Guard**| Unknown tools or missing parameters return structured JSON-RPC error codes | `mcp_security.test.ts` | **Passed** |
| **12** | **MCP Workspace Confinement** | Tools reject file paths outside authorized project boundary | `mcp_security.test.ts` | **Passed** |
| **13** | **Secret Scrubbing** | Built-in patterns exclude `.env*`, `id_rsa*`, PKCS#8 keys, and API tokens | `audit_production_security.test.ts` | **Passed** |
| **14** | **Dynamic Code Fence** | Escapes triple/quadruple backticks preventing prompt breakout | `audit_production_security.test.ts` | **Passed** |
| **15** | **Binary Rejection** | Extension and null-byte checks skip binary and object files | `mcp_security.test.ts` | **Passed** |
| **16** | **Atomic Persistence**| Temporary file write and atomic rename prevent corrupt indexes | `mcp_security.test.ts` | **Passed** |
| **17** | **Lock Concurrency** | Exclusive `ProjectLock` with PID and timeout prevents index collision | `mcp_security.test.ts` | **Passed** |
| **18** | **Symlink Boundaries**| Traversal stops at project boundary; symlinks pointing outside root are rejected | `audit_production_security.test.ts` | **Passed** |
| **19** | **Retrieval Freshness**| Filter stop words, singular/plural stem matching, and extract constants | `audit_production_security.test.ts` | **Passed** |
| **20** | **Performance Benchmarks** | Evaluates 4 configurations with sub-10ms latency and ~70% token savings | `performance_benchmarks.test.ts` | **Passed** |
| **21** | **Auto-Sync Lifecycle** | Post-task sync on success/failure/cancel with workspace switch/close protection | `autoSyncLifecycle.test.ts` | **Passed** |
| **22** | **Task Planning & Graph Workflow** | Code mode workflow, file prioritization, caller/test expansion, generation guards | `codeModeWorkflow.test.ts` | **Passed** |
| **23** | **Production Hardening** | Process tree cleanup, timeout/signal exit codes, shell safety, dual-copy crash consistency | `finalHardening.test.ts` | **Passed** |
| **24** | **Release Hardening & Incarnations** | Incarnation identity tokens, process group termination, persistence boundaries, legacy fallback | `releaseHardening.test.ts` | **Passed** |
| **25** | **MCP Response Bounds** | Every tool result and error stays under the byte ceiling; pagination fields; oversized ids rejected | `mcpBounds.test.ts` | **Passed** |
| **26** | **Metadata-first Reads** | `kai_read_range` ranges, ambiguity, stale hashes, confinement and secret screening on indexed files | `mcpReadRange.test.ts` | **Passed** |
| **27** | **Index Cache Safety** | Bounded cache, concurrent reads, project switching, rename, deletion, corruption, no mutation of the frozen snapshot | `indexCacheSafety.test.ts` | **Passed** |
| **28** | **Index Freshness & Skips** | Skip records for rejected files, scan completeness, drift detection cost, link handling | `indexFreshness.test.ts` | **Passed** |
| **29** | **Interrupted / Failed Writes** | Partial temp files never served; a failed save keeps the last complete snapshot and recovers; removed storage is not served from the cache | `indexInterruption.test.ts` | **Passed** |
| **30** | **Ranking & Anchoring** | Rarity-weighted symbol ranking; exact identifiers outrank split-word matches; anchored relevance floor | `retrievalRanking.test.ts`, `retrievalExpansion.test.ts` | **Passed** |
| **31** | **Bounded Neighbour Expansion** | Callers and tests of the anchored symbol: caps, token budget, summary omission, secret screening, deleted files, determinism, explicit-budget opt-out | `retrievalExpansion.test.ts` | **Passed** |
| **32** | **Symbol Extraction** | Text-based extractor fixtures: wrapped signatures, members, ranges, import forms | `symbolExtraction.test.ts` | **Passed** |
| **33** | **Integration Parsing & Detection** | Azure DevOps remote forms (cloud, legacy, SSH, Server), trailing `.git`, embedded credentials never read, WIQL escaping, HTML to text, mappers | `integrationsParsing.test.ts` | **Passed** |
| **34** | **Integration Core** | Accounts apart from the single per-folder binding, token never in `config.json`, project switching validated against Azure, removal everywhere, access checks, remote/account pairing rules; merge branch: default, only a change stored, refused when not a branch of the repository, offline save allowed, kept when the project is switched, branch list from the repository; branch naming regex: valid, empty and removable, broken patterns refused with a reason, stored per field | `integrationsCore.test.ts`, `workflowRules.test.ts` | **Passed** |
| **35** | **Integration Provider, HTTP & Secrets** | Azure REST calls against a fake server (WIQL, pull requests, builds, discovery), retry/size/auth handling, secret redaction, DPAPI / Keychain / Secret Service stores | `integrationsAzureProvider.test.ts`, `integrationsHttpSecrets.test.ts` | **Passed** |
| **36** | **Integration MCP Tools** | Tool list is exactly the code tools when a folder is not connected; bounded, paged responses marked as untrusted data; no code-map indexing for these calls; `kai_workflow_rules`: the configured merge branch, else the repository default, nothing validated or blocked | `integrationsMcp.test.ts`, `workflowRulesService.test.ts` | **Passed** |
| **37** | **Integration CLI & Desktop Bridge** | `kai integration`, `kai azure`, `kai remove --name`, agent wiring in a sandboxed home; desktop service and Integrations tab; Rust JSON bridge; the **More** rules section (hidden until opened, validated, saved, reset) | `integrationsCli.test.ts`, `integrationService.test.ts`, `integrationsPanel.test.tsx`, `src-tauri/src/integrations.rs`, `workflowRulesPanel.test.tsx` | **Passed** |
| **38** | **Shortcuts, Palette & First Paint** | Reserved shortcut conflicts, palette contents, startup colors in step with the theme table, bounded shutdown; Windows Terminal-style defaults (no conflicts, no `Ctrl+Alt`, recorder round-trip), one-time migration of untouched legacy shortcuts, Settings → Shortcuts groups / per-row reset / named conflicts | `shortcutsReserved.test.ts`, `shortcutDefaults.test.ts`, `modalBehavior.test.tsx`, `startupPaint.test.ts`, `src-tauri/src/shutdown.rs` | **Passed** |

---

## 4. Verification Commands

Run all verification checks locally prior to committing:

```bash
# 1. Full TypeScript, Formatting & Intelligence Test Suite (Vitest - 94 test files, 1407 tests: 1398 pass, 8 environment-skipped, 1 needs file-symlink privileges on Windows)
npm run check

# 1b. Same gate inside Docker (no host Node/Rust install needed)
npm run test:docker:build
npm run test:docker            # all | frontend | rust | pty via npm run test:docker:<step>

# 2. Standalone CLI Build
npm run build:cli

# 3. CLI Smoke & Benchmark Verification
./bin/kai.js --help
./bin/kai.js code .
./bin/kai.js run -- node -e "console.log('test')"
./bin/kai.js graph rebuild .
./bin/kai.js status .
./bin/kai.js bench .

# 4. Rust Backend Formatting Check
cargo fmt --manifest-path src-tauri/Cargo.toml --check

# 5. Rust Backend Linter Check
cargo clippy --no-default-features --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings

# 6. Rust Backend Unit Tests (177 tests)
cargo test --no-default-features --manifest-path src-tauri/Cargo.toml --lib

# 7. Real PTY Integration Tests (19 tests)
cargo test --no-default-features --manifest-path src-tauri/Cargo.toml --test pty_integration_tests
```
