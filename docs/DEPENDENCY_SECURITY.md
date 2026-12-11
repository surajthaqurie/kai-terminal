# Dependency security

What checks the third-party code Kai builds on, and what to do when a check fails (CI2-10).

## Rust (`src-tauri/Cargo.lock`)

| Check | Where | Fails on |
| :--- | :--- | :--- |
| `cargo audit --file src-tauri/Cargo.lock` (cargo-audit **0.23.0**) | ci.yml `dependency-security` | a RustSec vulnerability in any crate |
| `cargo deny --manifest-path src-tauri/Cargo.toml --locked check` (cargo-deny **0.22.0**, policy `src-tauri/deny.toml`) | ci.yml `dependency-security` | a vulnerability; an unmaintained or unsound notice for a crate Kai depends on **directly**; a **yanked** crate in the lock; a licence outside the allow-list; a crate from anywhere but crates.io; a `*` version requirement |
| `--locked` on every cargo build and test | ci.yml, release.yml, perf.yml | a `Cargo.toml` change without the matching lock change |

Both tools are installed by `taiki-e/install-action` at a pinned version (`tool: cargo-audit@0.23.0,cargo-deny@0.22.0`); the action itself is pinned to a commit.

`deny.toml` in short:
- **Licences allowed:** MIT, MIT-0, Apache-2.0 (also with LLVM-exception), BSD-3-Clause, BSL-1.0, ISC, 0BSD, Zlib, Unlicense, CC0-1.0, Unicode-3.0, CDLA-Permissive-2.0 (webpki-roots' CA list) and MPL-2.0 (file-level copyleft; cssparser, selectors, dtoa-short and option-ext, used unmodified through Tauri). LGPL is not allowed on its own; r-efi offers it only as one of three choices and MIT is taken.
- **Duplicates** (several versions of `windows-sys`, `toml`, `syn`, ... through Tauri) are warnings, not failures: Kai cannot unify them, and refusing them would block every Tauri update. New ones show in the CI log.
- **Transitive unmaintained crates** (chrono, pin-utils, proc-macro-error, serial, zbus_names, zvariant, glib; via Tauri, GTK and portable-pty) are reported by `cargo audit` as warnings and are not failures: there is no maintained replacement Kai can choose.
- **No crate is banned** by name: nothing has a concrete reason to be.

Adding an exception is a reviewed change to `deny.toml` with a reason next to it, never a flag on the command line in CI.

### When a check fails

1. Read the advisory (`https://rustsec.org/advisories/<ID>`).
2. Prefer the fix: `cargo update -p <crate> --precise <patched version>` (smallest change that is patched; check `cargo tree -i <crate>` for who pulls it in). Run the tests, commit `Cargo.lock`.
3. If no fix exists and the code path is not reachable, add the ID to `[advisories] ignore` in `deny.toml` **and** to cargo-audit's ignore list with the reason and a date to look again. Never ignore a vulnerability that is reachable.
4. Yanked crate: update to a non-yanked release (a yank usually means the release was broken).

Phase 3 state (2026-12-11): three serde_json advisories (RUSTSEC-2026-0649, -0650, -0659), unsound notices for rustix and tokio, and five yanked releases (serde, serde_core, serde_derive, async-executor, pin-project-lite) were fixed by `cargo update -p ... ` to the nearest patched releases (serde_json 1.0.157, tokio 1.53.3, rustix 1.1.6, serde 1.0.230, async-executor 1.14.1, pin-project-lite 0.2.19). `cargo audit` then reports 0 vulnerabilities and 8 informational warnings; `cargo deny check` passes.

## JavaScript

| Check | Where | Fails on |
| :--- | :--- | :--- |
| `npm audit --omit=dev --audit-level=high` | ci.yml (every OS and the `dependency-security` job) | a high or critical advisory in a production dependency |
| `npm audit --audit-level=high` (all, incl. dev tooling) | `dependency-security` | warning only |
| `npm audit --omit=dev` in `kai-website` | `dependency-security` | warning only |
| `npm ci` | every job | a lockfile out of step with `package.json` |

Dependabot (`.github/dependabot.yml`) proposes updates for npm (root and `tools/lint`), cargo and GitHub Actions.

## Downloaded binaries

| What | Verified by |
| :--- | :--- |
| Bundled Node.js runtime (`scripts/fetch-node.mjs`) | OpenPGP signature of `SHASUMS256.txt` against Node.js release keys committed in `scripts/node-release-keys/` (pinned fingerprints), then SHA-256 of the archive (CI2-08) |
| msedgedriver (e2e, Windows) | Authenticode signature, signer must be Microsoft Corporation |
| tauri-driver | `cargo install --version 2.1.0 --locked` from crates.io |
| cargo-audit, cargo-deny, cargo-cyclonedx | pinned versions through `taiki-e/install-action` (pinned commit), which checks its downloads |
| GitHub Actions | every `uses:` pinned to a full commit SHA (`workflowPinning.test.ts`) |
