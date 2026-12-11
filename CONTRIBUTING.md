# Contributing to Kai Terminal

Thanks for helping. This page is the short version of how to set up, test and get a change in.
Details live in the linked documents.

## 1. Set up

- Toolchains and OS packages: `DEVELOPMENT.md` (Node.js 24, Rust (CI uses the exact version in
  `scripts/rust-toolchain-version.txt`), the Tauri system libraries on Linux) and
  `BUILD_DEPENDENCIES.md`.
- `npm ci` installs the app's dependencies; `npm run lint:install` installs the separate ESLint
  toolchain in `tools/lint` (it runs on TypeScript 6 while the app uses TypeScript 7; see
  `docs/audit/CI-08-LINT-INVESTIGATION.md`).
- `npm run tauri dev` starts the desktop app; `npm run dev` the web preview.
- No Node or Rust on the machine: `npm run test:docker` runs the checks in a container.

## 2. Running the tests

Everything about tests is in **`docs/TESTING.md`**. The essentials:

```bash
npm run check                 # typecheck + Prettier + Vitest
npm run lint:eslint           # ESLint (src, e2e, scripts/*.mjs)
npm run prepush               # typecheck, Prettier, cargo fmt, clippy, Rust unit tests (no Vitest)
cargo test --locked --no-default-features --manifest-path src-tauri/Cargo.toml --test pty_integration_tests
```

**Prerequisites the tests expect:** `git` and `node` on PATH (Rust tests that need them fail,
with a message, when they are missing). `gpg` for the Node.js signature tests. On Windows, file
symlink tests need Developer Mode; without it they are skipped and listed as skipped. To make a
missing prerequisite fail instead of skip on your machine, as CI does:
`KAI_TEST_REQUIRE=git,symlinks npm test`.

**Tiers:** the normal suite asserts behaviour, not speed. Timing thresholds are the perf tier
(`npm run test:perf`, on a quiet machine); environment-gated Rust tests are `#[ignore]`d and run
with `--ignored` (table in `docs/TESTING.md`, section 3). End-to-end tests drive the built app:
`docs/TESTING.md`, section 6.

**Never make a check pass by hiding it:** no early `return` that turns "could not check" into
"passed", no raised timeout without evidence that the work really takes that long, no
`continue-on-error`. A test that cannot run in an environment skips with a reason.

## 3. Making a change

- Branch from `main`; keep a change to one concern.
- Rust: `cargo fmt`; clippy must be clean in both configurations (`--no-default-features` and
  the default GUI build, which needs `npm run build` first for `dist/`).
- TypeScript: strict `tsc`, ESLint with zero warnings, Prettier.
- **A new Tauri command** is added in three places that tests keep in step: the function with
  `#[tauri::command]`, `generate_handler![...]` in `src-tauri/src/lib.rs`, and `APP_COMMANDS` in
  `src-tauri/build.rs`; plus which windows may call it in `src-tauri/tests/window_policy.json` and
  the capability files. The IPC contract test (`npm run ipc:contract`) then checks every
  frontend call to it: name, argument names, required arguments. A command nothing invokes
  fails the contract unless listed with a reason in `src-tauri/tests/ipc_uninvoked.json`.
- **A dependency** is a decision, not a convenience: prefer what is already in the tree. Rust
  crates must pass `cargo deny` (licences, sources; `src-tauri/deny.toml`) and `cargo audit`
  (`docs/DEPENDENCY_SECURITY.md`). Commit the lockfile change with it.
- **Workflows** (`.github/workflows/`): pin every action to a commit, keep the token read-only,
  give every job a timeout, use `--locked`; `workflowPolicy.test.ts` and `workflowPinning.test.ts`
  check it. A workflow that parses is not a workflow that works: say what you ran.
- Security-relevant changes (process launching, file access, the updater, the ACL): read
  `SECURITY.md` first.
- User-visible changes: add a changeset (`npm run changeset`).

## 4. Pull requests

CI (`.github/workflows/ci.yml`) must be green: six native runners, end-to-end on Linux and
Windows, lint, dependency security, the website build. Describe what you verified and on which
OS, and what you could not verify. Skipped tests are listed in each job's summary: read them.

## 5. Releases

Maintainers only: `RELEASE_GUIDE.md` (signing secrets, the bundled Node.js runtime and its
release keys, the GitHub App for the weekly Node PR, repository settings, the checklist).
