# Phase 2: Release Integrity and Distribution

Covers CI2-01 (macOS signing and notarization, `KAI_REQUIRE_SIGNING`), CI2-03 (updater signing integrity) and CI2-02 (installer smoke tests). Date: 2026-12-10. All changes are uncommitted in the working tree, on top of the uncommitted Phase 1 work.

## Prerequisite: Phase 1 has not passed a final verification audit

No Phase 1 verification report exists in the repository, its parent folders or the session's notes. The Phase 1 changes (REL2-xx, SEC2-xx, ARCH2-03) are uncommitted and have not run in CI on any platform. Before Phase 2 changes started, the full local suite was green except two load-timing flakes (`integrationsCli` "is safe to run again" timeout and an `appShell` worker start timeout), both passing alone. **Phase 2 was implemented on top of an unaudited Phase 1.** That audit, and a CI run of both phases together, are still needed.

## What was found (audit, before changes)

| # | Finding | Evidence |
| :--- | :--- | :--- |
| A1 | macOS: `kai.app` was signed **after** the DMG was built; the DMG (holding the unsigned app) was then notarized. Keychain never unlocked or on the search list. | `release.yml` before; v0.2.3 `kai_0.2.3_aarch64.dmg`: no code signature (`CodeSignatureOffset` 0, no Developer ID string, no signature magic) |
| A2 | Every signing step skipped silently when its secret was absent and reported success. No requirement on tags. | v0.2.3 NSIS `.exe`, MSI and the `kai.exe` inside the MSI: `NotSigned` |
| A3 | `UPDATE_SIGNING_KEY` absent: the publish step exited 0 without it. | v0.2.3 has no `SHA256SUMS`/`SHA256SUMS.sig` (HTTP 404) |
| A4 | v0.2.3 `kai.exe` **embeds** updater public key `b4bc14a7…79b9`. The guide said v0.2.3 predated verification. | String found in the binary extracted from the MSI |
| A5 | Updater took the version from the unsigned URL tag: an old, validly signed installer re-published under a new tag passed the "newer" check. | `updater.rs` before; regression test `a_signed_old_installer_republished_under_a_newer_tag_is_refused` |
| A6 | Window between verification and the helper running the installer: the helper did not re-check the file. | `updater.rs` helper scripts before |
| A7 | Published releases were re-uploaded: v0.2.3 assets replaced from 5 different commits; "Clear existing assets" step. | GitHub API: release runs for tag v0.2.3 |
| A8 | Workflow-level `contents: write` for every job; `TAURI_SIGNING_PRIVATE_KEY` handed to the bundler though unused; macOS bundling `continue-on-error`. | `release.yml` before |
| A9 | No installer was ever installed or launched by CI. | `release.yml` before |

## What changed

- **`release.yml`**: jobs `preflight` → `gate` → `build` → `smoke` → `publish`. Read-only by default; write only in `publish`. Signing required on every tag (cannot be switched off) or by the `require_signing` input. The tag must be on the default branch. macOS builds the `.app`, then `macos-package.sh` signs, notarizes, staples and only then builds and notarizes the DMG. Windows signs through Tauri's `signCommand`, then verifies every signature. 11 installer smoke runs. `publish` refuses a published release, signs `SHA256SUMS`, checks it independently with OpenSSL, uploads into a draft, checks the draft's asset list, then publishes. No `continue-on-error`; unused Tauri updater secrets removed.
- **New scripts** (`scripts/release/`): `signing-preflight.mjs`, `windows-sign.ps1`, `macos-package.sh`, `verify-release-signing.sh`, `smoke-linux.sh`, `smoke-windows.ps1`, `smoke-macos.sh`; `src-tauri/macos/node.entitlements`.
- **`sign-release-checksums.sh`**: fails without the key when signing is required.
- **Updater** (`update_verify.rs`, `updater.rs`): the version is read from the signed installer name, must equal the tag and be strictly newer. Helpers get the verified SHA-256 and re-check it right before installing (Windows: the file stays open read-only through the install; `.deb`: copied to a root-only folder and the copy checked and installed). The outcome goes to `update-helper.log`.
- **Docs**: `RELEASE_GUIDE.md` (roles, secrets, signing, notarization, key compatibility, smoke testing, checklist), `SECURITY.md`, `KNOWN_LIMITATIONS.md`, `INSTALL.md`, `BUILD_DEPENDENCIES.md`, an `IMPLEMENTATION-STATUS.md` correction, a changeset.

## Production requirements: status

"Code" = implemented in the repository. "GitHub" = configured in the repository's settings/secrets. "Credentials" = exercised with the real credentials. "Release" = proven on a real release artifact.

| Requirement | Code | GitHub | Credentials | Release |
| :--- | :--- | :--- | :--- | :--- |
| `KAI_REQUIRE_SIGNING` enforcement | Yes (tested) | n/a | n/a | No (no tag run yet) |
| Windows Authenticode | Yes (requirement tested; signing not exercised, no `signtool`/certificate here) | **No evidence** (v0.2.3 unsigned) | No | No |
| macOS Developer ID signing | Yes (order tested with tool stand-ins; never run on a Mac) | **No evidence** (v0.2.3 unsigned) | No | No |
| macOS notarization and stapling | Yes (as above) | **No evidence** | No | No |
| Updater signature (`UPDATE_SIGNING_KEY`) | Yes (tested with throwaway keys) | **No** (v0.2.3 has no signature files) | No; whether the private key for `b4bc14a7…` is held is unknown | No |
| Updater version binding and helper re-check | Yes (tested; the Windows helpers ran for real on Windows 11, the `.deb` and AppImage helpers in a Debian 12 container) | n/a | n/a | No |
| Installer smoke tests | Yes | n/a | n/a | Partly: real v0.2.3 x86_64 `.rpm` (Fedora 45), `.deb` (Ubuntu 22.04) and AppImage (Ubuntu 24.04) passed locally. Windows, macOS and ARM64 not run |
| Immutable releases, tag protection | Workflow refuses to change a published release | **Not verified** (needs a maintainer) | n/a | n/a |

## Maintainer actions (in order)

1. Find out whether the Ed25519 private key for `src-tauri/update-public-key.hex` (`b4bc14a7…`) still exists. If yes: set it as `UPDATE_SIGNING_KEY`. If no: decide on a new pair knowing that v0.2.3 users must update by hand once (RELEASE_GUIDE 1.3). Do not generate one without that decision.
2. Obtain a Windows code-signing certificate. A new one is hardware-bound, so a `.pfx` may not be possible; then adapt the `-Sign` step to the provider's cloud signer (RELEASE_GUIDE 1.1). Set `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD`.
3. Obtain a Developer ID Application certificate and set the six `APPLE_*` secrets (RELEASE_GUIDE 1.2).
4. Apply RELEASE_GUIDE 1.6: immutable releases, `v*` tag protection, read-only default token.
5. Commit and push Phases 1 and 2 to a branch; let `ci.yml` run on all platforms.
6. Run `release.yml` by hand with `require_signing` ticked. That proves the secrets, signing, notarization and all 11 smoke tests without publishing.
7. Release the next version as a new tag (never re-tag v0.2.3), then update from v0.2.3 in-app and check `update-helper.log`.

## Findings outside Phase 2 scope (not changed)

- The AppImage's launcher runs `kai open` plus the user's arguments, so `AppImage --version` opens the window.
- Recent dependabot PR CI runs on GitHub fail (not investigated).
- Two load-timing test flakes (Phase 3).

## Corrections (release-integrity follow-up, 2026-12-11)

Facts above that no longer hold or were inaccurate; the rest of this report is unchanged.

- **Jobs.** `release.yml` also has `updater-interop` (added in Phase 3, CI2-06; `publish` needs it) and, opt-in, `npm-pack` and `npm-publish`. Every job that receives a signing secret now runs in the protected `release` environment (RELEASE_GUIDE 1.6, now mandatory, not optional).
- **Windows signing.** Tauri no longer builds and signs in one step: the app is compiled with no signing credential (`tauri build --no-bundle`), and only the bundle-and-sign step (`tauri bundle`) holds the secrets. Maintainer action 2 no longer needs code changes: `windows-sign.ps1` has a second mode, Azure Trusted Signing (`WINDOWS_SIGNING_MODE=azure-trusted-signing`), next to `pfx`; both pin the expected signer (`WINDOWS_SIGNER_THUMBPRINT` / `WINDOWS_SIGNER_SUBJECT`). RELEASE_GUIDE 1.0b lists the secrets and variables of each mode.
- **Notarization.** "Credentials stored in the temporary keychain, not on the command line" was inaccurate for the Apple ID: `notarytool store-credentials --password` takes the app-specific password on its command line. An App Store Connect API key (no secret on any command line) is now the preferred mode; the Apple ID remains the fallback. "Six `APPLE_*` secrets" is now four plus one of two notarization sets.
- **`SHA256SUMS` format.** The earlier guide said Git Bash's `*name` lines are rejected by the app. The app accepts both `<hash>  <name>` and `<hash> *<name>`; it was the ignored interop test that expected the two-space form. `sign-release-checksums.sh` now always writes the two-space form.
- **Updater helper.** In addition to the hash re-check, the Windows and macOS helpers now check the platform signature against the running app's when the running app is signed (RELEASE_GUIDE 3); `.rpm` gets the `.deb` treatment; pre-releases are ordered and offered by semver.
- **Not run on GitHub Actions.** None of the release-workflow changes, Phase 2's included, has run on GitHub Actions yet.
