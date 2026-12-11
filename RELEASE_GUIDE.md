# Production Release & Deployment Guide

This guide covers code signing and notarization, the release secrets, installer generation and smoke testing, GitHub Release publication, and the release checklist. Section 1.0 separates what developers, CI, the release workflow and the maintainer each need.

---

## 1. Code Signing, Notarization & Release Secrets

Every published installer is signed (Windows Authenticode; macOS Developer ID, notarized and stapled) and listed in a signed `SHA256SUMS` that the in-app updater checks. `.github/workflows/release.yml` **enforces** this: a tag build that is missing a credential, or whose signature, notarization, smoke test or updater signature fails, publishes nothing.

> [!IMPORTANT]
> **Secrets security.** Certificates, passwords and private keys live only in GitHub Actions secrets of this repository. Never commit them, paste them into issues or logs, or store them in the repository in any form. Every script prints a secret's *name* when it is missing or wrong, never its value. The tests use throwaway credentials generated at test time.

### 1.0 Who does what

| Role | What they need | What they do |
| :--- | :--- | :--- |
| **Developer** | Nothing secret | Builds locally (`npm run tauri build`), unsigned. `KAI_REQUIRE_SIGNING` is unset, so the signing scripts warn and continue. Runs the release tests (`npm run test:ci` includes them, with throwaway keys). |
| **CI (`ci.yml`, pull requests)** | Nothing secret | Never sees a signing secret; never depends on Apple, a timestamp server or a certificate. |
| **Release workflow (`release.yml`)** | The secrets below | On a tag `v*.*.*`, signing is required (`KAI_REQUIRE_SIGNING`, decided from the ref, cannot be switched off). A manual run (`workflow_dispatch`) builds unsigned unless `require_signing` is ticked, and never publishes. |
| **Maintainer only** | Repository admin | Obtains the certificates and the Apple account, sets the secrets, keeps the updater private key, tags releases, and applies the repository settings in section 1.6. |

### 1.0a `KAI_REQUIRE_SIGNING`

Signing is **required** when the run is for a release tag (`GITHUB_REF` = `refs/tags/v…`) or `KAI_REQUIRE_SIGNING` is `1`/`true`/`yes`. Each script decides this on its own, so no single step can be skipped into an unsigned release:

| Script | When required and a credential is missing | When not required |
| :--- | :--- | :--- |
| `scripts/release/signing-preflight.mjs` (job `preflight`, first) | fails in a minute, naming each missing secret | warns, continues |
| `scripts/release/windows-sign.ps1` | `-Prepare` fails; `-Verify` fails if anything was not signed | builds unsigned |
| `scripts/release/macos-package.sh` | fails before anything is signed or built | builds an unsigned DMG |
| `scripts/sign-release-checksums.sh` | fails; no `SHA256SUMS` | warns; no `SHA256SUMS` |
| `scripts/release/smoke-*.{sh,ps1}` (`--require-signature`) | installer without a valid signature/notarization fails | signature not checked |

A credential set that is only *partly* configured (for example the certificate without its password) fails in every mode: it is a mistake, not a choice. The preflight also opens each `.p12`/`.pfx` with its password, checks the Apple team ID and identity agree, and derives the public half of `UPDATE_SIGNING_KEY` and compares it with the key compiled into the app.

### 1.0b Required secrets (names only; never document values)

Settings → Secrets and variables → Actions → **Secrets**. A tag release needs all nine.

| Secret | Used by | Contents |
| :--- | :--- | :--- |
| `WINDOWS_CERTIFICATE` | build (Windows) | Base64 of the code-signing `.pfx` (section 1.1) |
| `WINDOWS_CERTIFICATE_PASSWORD` | build (Windows) | The `.pfx` password |
| `APPLE_CERTIFICATE` | build (macOS) | Base64 of the **Developer ID Application** certificate and private key, exported as `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | build (macOS) | The `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | build (macOS) | `Developer ID Application: <Name> (<TEAMID>)` exactly as `security find-identity -v -p codesigning` prints it |
| `APPLE_ID` | build (macOS) | The Apple ID e-mail of the developer account used for notarization |
| `APPLE_PASSWORD` | build (macOS) | An **app-specific password** for that Apple ID (appleid.apple.com → Sign-In and Security), not the account password |
| `APPLE_TEAM_ID` | build (macOS) | The 10-character team ID (must match the one in `APPLE_SIGNING_IDENTITY`) |
| `UPDATE_SIGNING_KEY` | publish | The updater's Ed25519 private key, PKCS#8 PEM (section 1.3) |

The workflow passes each secret only to the step that uses it. `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_KEY_PASSWORD` are **no longer used**: Kai does not use Tauri's updater plugin, so those secrets can be deleted (`workflowPolicy.test.ts` fails if a `TAURI_*` variable comes back into a workflow).

Not needed for a release, but for the weekly bundled-Node pull request (section 1.5):

| Name | Kind | Contents |
| :--- | :--- | :--- |
| `KAI_BOT_CLIENT_ID` | **variable** | Client ID of the GitHub App that opens the pull request (public, so a variable) |
| `KAI_BOT_PRIVATE_KEY` | secret | A private key (`.pem`) generated for that App |

To check what is configured without revealing anything: run the workflow by hand with `require_signing` ticked. The `preflight` job's summary lists every category as complete, missing or partial.

### 1.1 Windows code signing (Authenticode)

- **How it is signed.** `windows-sign.ps1 -Prepare` decodes the `.pfx` into the runner's temp folder (readable only by the runner account), finds `signtool.exe` in the Windows SDK, and points Tauri's `bundle.windows.signCommand` at `windows-sign.ps1 -Sign %1`. The bundler then signs `kai.exe`, the NSIS installer and its uninstaller, and the MSI as it builds them, each with SHA-256 and an RFC 3161 timestamp (`http://timestamp.digicert.com`, three attempts), verified with `signtool verify /pa`. After the build `-Verify` checks every `.exe`/`.msi` with `Get-AuthenticodeSignature`, and the decoded certificate is deleted in an `always()` step.
- **Certificate.** An OV or EV code-signing certificate from a public CA, exported as `.pfx` with its private key; base64 it (`[Convert]::ToBase64String([IO.File]::ReadAllBytes('kai.pfx'))`) into `WINDOWS_CERTIFICATE`.
- **Limitation, read before buying:** since June 2023 public CAs issue code-signing keys only on hardware (a USB token or a cloud HSM), so a *new* certificate usually cannot be exported as `.pfx`. Then use a cloud signer (Azure Trusted Signing, DigiCert KeyLocker, a cloud HSM): replace only the `signtool sign` line of `-Sign` in `windows-sign.ps1` with that provider's signer and its credentials. Everything else (the requirement, the post-build verification, the smoke test's signature check) stays. Until then a tag release fails at the Windows signing preflight, as intended.
- **SmartScreen.** A newly signed publisher may still see a SmartScreen reputation prompt until downloads build reputation; signing makes the publisher name show and removes "Unknown publisher".

### 1.2 macOS code signing & notarization

- **How it is signed** (`scripts/release/macos-package.sh`, called after Tauri builds only the `.app`):
  1. a temporary keychain with a random password, the `.p12` imported, partition list set, added to the search list (restored afterwards; the keychain and decoded certificate are deleted on every exit);
  2. every nested Mach-O signed deepest-first (the bundled Node.js with `src-tauri/macos/node.entitlements`, which grants only the JIT entitlements V8 needs), then the `.app`, all with the hardened runtime (`--options runtime`) and a secure timestamp;
  3. `codesign --verify --deep --strict`, a check that the hardened runtime and team ID are set;
  4. the `.app` notarized (`notarytool submit --wait`, credentials stored in the temporary keychain, not on the command line) and stapled;
  5. only then the DMG built **from the stapled app**, signed, notarized and stapled;
  6. the DMG mounted and the app inside checked again: signature, staple, and `spctl` reporting "Notarized Developer ID".
  A rejected notarization prints Apple's log (`notarytool log`) and fails the job.
- **Why it changed.** The previous workflow signed `kai.app` *after* the DMG had been built, then notarized the DMG, which still held the unsigned app. The published v0.2.3 DMG is unsigned and not notarized (checked: no code signature in the image, `CodeSignatureOffset` 0).
- **Certificate.** In the Apple Developer account (paid membership), create a **Developer ID Application** certificate; export it with its private key from Keychain Access as `.p12`; `base64 -i kai.p12 | pbcopy` into `APPLE_CERTIFICATE`.
- **Notarization account.** `APPLE_ID` + an app-specific `APPLE_PASSWORD` + `APPLE_TEAM_ID`. (An App Store Connect API key would be preferable for a team; switching `macos-package.sh` to `notarytool store-credentials --key` is a small change.)

### 1.3 In-app update signing (`UPDATE_SIGNING_KEY`)

The in-app updater installs an update only when all of these hold (see `SECURITY.md`, "Updater integrity"):

1. `SHA256SUMS.sig` is a valid Ed25519 signature of `SHA256SUMS` by the key compiled into the running app (`src-tauri/update-public-key.hex`);
2. the downloaded installer's SHA-256 is the one `SHA256SUMS` lists for its name;
3. the version in that **signed name** equals the release tag and is strictly newer than the running app (an old, validly signed installer re-published under a newer tag is refused);
4. the installer still has that hash when the background helper runs it (the helper re-checks it, and on Windows holds the file open read-only from the check through the install).

The `publish` job creates `SHA256SUMS` and `SHA256SUMS.sig` (`scripts/sign-release-checksums.sh`), then checks them independently with OpenSSL (`scripts/release/verify-release-signing.sh`: signature against the compiled-in key, every uploaded installer listed once with a matching hash and the release version). A missing key, a key that does not match the app, or any mismatch fails the job before anything is uploaded.

Before that, the `updater-interop` job (Phase 3, CI2-06; `publish` needs it) signs a stand-in file with the same secret through the same script and runs the **app's own verifier** on the result (`src-tauri/tests/update_verify.rs`, `verifies_the_openssl_signed_release_files`, with the compiled-in key): OpenSSL's signature, the script's file format and the ring code the app ships must agree, or nothing is published. ci.yml runs the same test on every push with a throwaway key. To run it locally on Linux (or WSL; Git Bash's `sha256sum` writes `*name` lines the app rejects):

```bash
openssl genpkey -algorithm ED25519 -out /tmp/k.pem
openssl pkey -in /tmp/k.pem -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n' > /tmp/k.hex
mkdir -p /tmp/a && echo stand-in > /tmp/a/kai_0.0.0_amd64.deb
UPDATE_SIGNING_KEY="$(cat /tmp/k.pem)" bash scripts/sign-release-checksums.sh /tmp/a /tmp/signed /tmp/k.hex
KAI_TEST_SIGNED_RELEASE_DIR=/tmp/signed KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE=/tmp/k.hex \
  cargo test --locked --features gui-test --manifest-path src-tauri/Cargo.toml --test update_verify -- --ignored --exact verifies_the_openssl_signed_release_files
```

- **Secret format, exactly:** the file `openssl genpkey -algorithm ED25519` writes: `-----BEGIN PRIVATE KEY-----`, one base64 line, `-----END PRIVATE KEY-----`. Refused, with a specific message and never echoing the key: a passphrase-protected key (store `openssl pkey -in key.pem -out plain.pem`), an OpenSSH key, a public key or raw seed, a PEM pasted as one line. Windows line endings are fine.
- **Setting it:** `gh secret set UPDATE_SIGNING_KEY < update-signing-key.pem`. First check the pair matches the app: `openssl pkey -in update-signing-key.pem -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n'` must print exactly the contents of `src-tauri/update-public-key.hex`. Then remove the local copy (keep an offline backup, see below).
- **Current state (checked 2026-12-10):** v0.2.3 has no `SHA256SUMS`/`SHA256SUMS.sig`, so the secret was not set for it. Its `kai.exe` **does embed** public key `b4bc14a7…79b9` (the current `update-public-key.hex`), so every installed v0.2.3 trusts that key. This replaces the earlier note that v0.2.3 predated update verification.
- **Do not replace the public key casually.** Installed apps accept only updates signed by the key they embed.
  - If the maintainer **holds** the private key for `b4bc14a7…`: set it as the secret. Nothing else changes; installed v0.2.3 apps update in-app from the next release.
  - If that private key is **lost**: no future release can update v0.2.3 in-app. Generate a new pair, commit the new `.hex`, and say in the release notes that v0.2.3 users must install the next version once from the release page (the app points them there when verification fails). Never sign with a "development" key in its place.
  - **Planned rotation** (key still held): ship one release that embeds the NEW public key but is signed with the OLD key; switch the secret to the new key only for the release after. Switching both at once locks every installed app out of in-app updates.
- **Backup.** Keep the private key offline (e.g. a password manager vault or hardware-backed store) as well as in the secret: a GitHub secret cannot be read back.
- **Create a key pair** (only for a first key or an agreed rotation):
  ```bash
  openssl genpkey -algorithm ED25519 -out update-signing-key.pem
  openssl pkey -in update-signing-key.pem -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n' > src-tauri/update-public-key.hex
  ```
- **Check a published release** against the key shipped in the app: download the installers, `SHA256SUMS` and `SHA256SUMS.sig`, then `KAI_RELEASE_VERSION=<version> bash scripts/release/verify-release-signing.sh <installers folder> <folder with the two files> src-tauri/update-public-key.hex`.

### 1.4 Microsoft sign-in app (Azure DevOps and Teams)
- **GitHub Action Variables** (public IDs, so *variables*, not secrets):
  - `KAI_AZURE_CLIENT_ID`: Application (client) ID of Kai's multi-tenant Entra app. Covers Azure DevOps and, unless overridden, Teams.
  - `KAI_TEAMS_CLIENT_ID` (optional): a separate Teams-only app.
  - `KAI_REQUIRE_SIGNIN_APP` (optional): `1` fails a release build that has no ID. Set it once the ID exists.
- Registration steps: `docs/azure-devops-sign-in.md` and `docs/teams-sign-in.md`. A malformed ID fails the build.
- Check after release: `kai integration azure` and `kai integration teams` open the Microsoft sign-in page with no "not set up" message.

### 1.5 Bundled Node.js runtime
- The installers carry their own Node.js for the bundled `kai` CLI. The version is the single line in `scripts/bundled-node-version.txt` (currently the Node 24 LTS line, the one CI runs the tests on). `scripts/fetch-node.mjs` downloads it during the release build and refuses it unless (1) `SHASUMS256.txt` carries a valid OpenPGP signature (`SHASUMS256.txt.sig`) by a Node.js releaser whose key is **committed** in `scripts/node-release-keys/` and whose primary fingerprint is pinned in `trusted-fingerprints.txt` there (CI2-08, `scripts/verify-node-signature.mjs`), and (2) the archive's SHA-256 matches that signed file. It needs `gpg` (preinstalled on the Linux and macOS runners; Git for Windows ships one) and fails closed: there is no switch to skip it. `KAI_NODE_VERSION` overrides the pin for a local experiment (still verified).
- **When Node gets a new releaser** their signature fails with `signed by a key that is not trusted here (<KEYID>): NO_PUBKEY` until their key is added: follow `scripts/node-release-keys/README.md` (confirm the fingerprint in the Node.js README *and* in nodejs/release-keys, commit the key file and the fingerprint line, review it as a security change). When the pin moves, also refresh the test fixture `src/__tests__/fixtures/node-release/v<version>-SHASUMS256.txt(.sig)` (`nodeSignature.test.ts` tells you).
- CI, the release build and `Dockerfile.test` compile with one exact Rust version, the single line in `scripts/rust-toolchain-version.txt`. Local builds use whatever toolchain you have (there is deliberately no `rust-toolchain.toml`: on Windows rustup would install the MSVC variant for it, which breaks GNU-toolchain machines). To move to a newer Rust, change that file, every `toolchain:` line under `dtolnay/rust-toolchain` in `.github/workflows/*.yml` and `--default-toolchain` in `Dockerfile.test`; `workflowPinning.test.ts` fails until all of them agree. Run `npm run prepush` on the new version before merging, since a new compiler can bring new clippy warnings.
- Every release carries two software bills of materials (CycloneDX JSON), generated by the release gate job: `kai_<version>_sbom-npm.cdx.json` (`scripts/generate-sbom.mjs`: the JavaScript packages of the app and the CLI, including devDependencies the CLI build bundles through `noExternal` in `vite.cli.config.ts`, plus the bundled Node.js runtime) and `kai_<version>_sbom-rust.cdx.json` (`cargo cyclonedx`: the crates of the desktop binary). `node scripts/generate-sbom.mjs <dir>` writes the npm one locally.
- The publish job has GitHub sign build provenance for every installer and SBOM (`actions/attest-build-provenance`), after the files are renamed and version-checked. Check a download with `gh attestation verify <file> --repo surajthaqurie/kai-terminal`. This needs the repository to stay public (private repositories need GitHub Enterprise Cloud for attestations); `releaseProvenance.test.ts` fails if the attested and uploaded file lists drift apart.
- `.github/workflows/bundled-node.yml` runs weekly (and on demand): when nodejs.org lists a newer LTS release of the same major line it downloads it and verifies signature and checksum, then opens a pull request that changes the file. Merging the PR is what ships it.
  - **The pull request is opened by a GitHub App, not `GITHUB_TOKEN`** (CI2-08): GitHub starts no workflow for a PR that `GITHUB_TOKEN` opened, so such a PR never got CI. The workflow's own token is read-only; a short-lived installation token (`actions/create-github-app-token`, revoked when the job ends) pushes the branch and opens the PR, and CI runs on it like any other.
  - **One-time setup (maintainer):** create a GitHub App (Settings → Developer settings → GitHub Apps → New; no webhook) with repository permissions **Contents: Read and write** and **Pull requests: Read and write** and nothing else; install it on this repository only; generate a private key. Then set the repository **variable** `KAI_BOT_CLIENT_ID` (the App's Client ID) and the **secret** `KAI_BOT_PRIVATE_KEY` (the whole `.pem`). Without them the run fails at "Check the bot is configured" when there is a new version, with a message saying what to set. A fine-grained personal access token would also work technically but is tied to a person; the App is the supported setup. The "Allow GitHub Actions to create and approve pull requests" setting is no longer needed.
  - The App's push does not start this workflow again (it runs only on its schedule or by hand), and a branch that already exists for a version is left alone.
- To move to another major line (for example 24 to 26), edit the file by hand after running the test suite on that Node, then release.

### 1.6 Repository settings (maintainer only)

The workflow enforces what it can; these settings close the rest and cannot be set from the repository's files:

- **Immutable releases** (Settings → General → Releases): a published release's assets and tag can no longer be changed. The `publish` job already refuses to touch a published release; v0.2.3 was re-uploaded five times from different commits before this.
- **Tag protection / rulesets** for `v*`: only maintainers may create release tags; tags cannot be moved or deleted.
- **Branch protection** on the default branch (required reviews and CI). The release gate refuses a tag whose commit is not on the default branch.
- **Actions → General → Workflow permissions: "Read repository contents"**. Every workflow declares its own permissions (read-only, with write only in `release.yml`'s `publish`; `workflowPolicy.test.ts` enforces it), but a read-only default protects any workflow added later.
- **Required status checks** for the default branch: the ci.yml jobs, including both `End-to-end UI` legs (Linux and Windows are blocking since Phase 3), `Dependency Security Audit` (cargo-audit, cargo-deny, npm audit), `ESLint` (also the IPC contract and the scripts' format check) and `Website build`. A job name change needs the rule updated.
- Optionally move the signing secrets into a protected **environment** with required reviewers and restrict it to `v*` tags; then add `environment: release` to the `build` and `publish` jobs.

---

## 2. Installer Formats & Output Locations

The release workflow builds these on native runners and uploads them only after they pass section 4:

| Operating System | Installer | Extension | Built in |
| :--- | :--- | :--- | :--- |
| **Linux** x86_64, ARM64 | Debian package, RPM, AppImage | `.deb`, `.rpm`, `.AppImage` | `src-tauri/target/release/bundle/{deb,rpm,appimage}/` |
| **Windows** x86_64 | NSIS setup, MSI | `.exe`, `.msi` | `bundle/nsis/`, `bundle/msi/` |
| **Windows** ARM64 | NSIS setup | `.exe` | `bundle/nsis/` |
| **macOS** Apple Silicon, Intel | Disk image | `.dmg` | `bundle/dmg/`, made by `scripts/release/macos-package.sh` from `bundle/macos/kai.app` |

A local `npm run tauri build` makes unsigned versions of the same files.

---

## 3. Update Verification & Status

In-app release checking (`Settings > Updates`) queries the public GitHub Releases API (`https://api.github.com/repos/surajthaqurie/kai-terminal/releases/latest`). When a newer release exists, Kai downloads the installer for the platform and package type it was installed with (hosts are allow-listed to GitHub release assets), shows a two-step progress bar ("Downloading", then "Installing in the background"), and installs unattended:

| OS | Unattended path |
| :--- | :--- |
| **Windows** | Detached helper re-checks the installer's SHA-256 while holding it open read-only, runs the `.exe` (NSIS) or `.msi` silently, deletes it and reopens Kai |
| **macOS** | Helper re-checks the `.dmg`'s SHA-256, swaps the `.app` from it and reopens Kai |
| **Linux** | `.deb`: as root (`pkexec`), copied into a root-only folder, checked there, installed from the copy. AppImage: checked, then replaced in place |

Before anything runs, the download is verified (section 1.3): no valid `SHA256SUMS`/`SHA256SUMS.sig`, a hash mismatch, a signed name whose version differs from the tag, or a version that is not newer is refused, the file is deleted and the user is pointed to the release page. Installers are saved in a per-user folder (`%LOCALAPPDATA%\kai\updates`, `~/Library/Caches/kai/updates`, `$XDG_CACHE_HOME/kai/updates` or `~/.cache/kai/updates`), not the shared temp directory.

The helper writes what happened to `update-helper.log` in that folder: `verified; installing`, then `installed`, `refused: …` (the file changed after verification, or is missing) or `failed: …` (with the installer's exit code). After the restart Kai reports whether the update applied. A failed MSI install rolls back; an interrupted NSIS install, DMG swap or AppImage replacement is not transactional and can leave a partly updated copy, which running the installer from the release page repairs.

When no unattended path exists (read-only install location, no `pkexec`) the installer is opened for the user to finish by hand. Release assets must keep one installer per package type with the usual names (`kai_<version>_…-setup.exe`, `….msi`, `….dmg`, `….deb`, `….AppImage`, `kai-<version>-….rpm`): the version in the signed name is what the updater checks.

---

## 4. Installer Smoke Testing

The `smoke` job of `release.yml` installs **the exact files the build uploaded**, on clean machines, before `publish` may run. Eleven runs, all reported (no fail-fast):

| Platform | Formats | Where |
| :--- | :--- | :--- |
| Windows x64 | NSIS, MSI | `windows-latest` runner |
| Windows ARM64 | NSIS | `windows-11-arm` runner |
| macOS | Apple Silicon DMG, Intel DMG | `macos-15`, `macos-15-intel` runners |
| Linux x64 and ARM64 | `.deb` in `ubuntu:22.04`, `.rpm` in `fedora:45`, AppImage in `ubuntu:24.04` | Docker containers on native runners |

Each run (`scripts/release/smoke-{windows.ps1,macos.sh,linux.sh}`):

1. **signature** (when signing is required): Authenticode valid; on macOS the DMG and app signed, notarized, stapled, and accepted by Gatekeeper (`spctl`) as "Notarized Developer ID", with the quarantine flag set as a browser would;
2. **install** silently (NSIS `/S`, `msiexec /qn`, mounting the DMG and copying the app, `apt-get`/`dnf` resolving the package's dependencies from the distribution);
3. **check** the installed version (uninstall entry, `Info.plist`, `kai --version`), the bundled Node.js runs, the bundled CLI is present, and on Linux no shared library is missing;
4. **launch** and wait for the "Kai Terminal" window (Linux under Xvfb), then require the app to still be running 10 seconds later;
5. **uninstall** and check no files, registry entry or process is left.

Run one locally against a real installer (never against a mocked one):

```bash
# Linux, in a throwaway container (needs Docker)
docker run --rm -v "$PWD/artifacts:/artifacts:ro" -v "$PWD/scripts/release:/smoke:ro" fedora:45 \
  bash /smoke/smoke-linux.sh rpm /artifacts/kai-0.2.3-1.x86_64.rpm 0.2.3
# macOS (installs into a private folder, not /Applications)
bash scripts/release/smoke-macos.sh kai_0.2.3_aarch64.dmg 0.2.3
```

`smoke-windows.ps1` installs into the real Windows user profile, so it refuses to run where Kai is already installed: use a clean VM or Windows Sandbox.

Verified so far (2026-12-10, real v0.2.3 x86_64 files from the GitHub release, local Docker): Fedora 45 `.rpm`, Ubuntu 22.04 `.deb` and Ubuntu 24.04 AppImage passed every step. The Windows, macOS and ARM64 runs have not run yet (they need the GitHub runners; the Windows script must not run on a machine where Kai is installed).

The AppImage relies on the libraries every desktop has (fontconfig, HarfBuzz, FriBidi, EGL/GL, X11; the AppImage exclude list), so its run installs exactly those first. Its `--version` is asked of the binary inside it: the AppImage's launcher runs the desktop entry's `kai open` with the arguments appended, so `kai_<version>_amd64.AppImage --version` opens the window instead of printing the version (see `KNOWN_LIMITATIONS.md`).

---

## 5. Production Release Checklist

Maintainer-only steps are marked **(maintainer)**.

Before tagging:

- [ ] **(maintainer) Secrets present:** run `release.yml` by hand with `require_signing` ticked; the `preflight` summary must show all four categories complete, and the run must pass build and smoke (it never publishes).
- [ ] **(maintainer) Repository settings** in section 1.6 applied (immutable releases, tag protection).
- [ ] **Quality checks:** `npm run check`; `cargo test --no-default-features --manifest-path src-tauri/Cargo.toml --lib`; `cargo test --no-default-features --manifest-path src-tauri/Cargo.toml --test pty_integration_tests`.
- [ ] **GUI-feature security tests:** `npm run build`, then `cargo test --features gui-test --manifest-path src-tauri/Cargo.toml --test window_acl --test update_verify --test update_flow`, and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`.
- [ ] **CI is green for the commit, on the default branch:** the release `gate` refuses a tag otherwise (it waits up to 30 minutes for a running CI).
- [ ] **Docs match the code:** `SECURITY.md` (CSP, capability lists, secrets piped on stdin, network contacts), `KNOWN_LIMITATIONS.md`, the "what runs while idle" table in `ARCHITECTURE.md`.
- [ ] **Bundle size budget:** after `npm run build`, `npm run check:bundle`.
- [ ] **Bundled Node.js current:** merge or consider any open "bundle Node.js" pull request (section 1.5).
- [ ] **Version:** `npx changeset version`, then `npm run version:sync`; add the release title to `kai-website/scripts/release-titles.json`.
- [ ] **Website data:** `node kai-website/scripts/sync-changesets.mjs && node kai-website/scripts/sync-docs.mjs`, then `npm run build:website`.
- [ ] **(maintainer) Tag a NEW version** and push it. Never re-tag or re-release a published version: the `publish` job refuses, and installed apps may already have seen it.
  ```bash
  git tag v0.2.4
  git push origin v0.2.4
  ```

After the run:

- [ ] Every job is green: preflight, gate, six builds, eleven smoke tests, publish.
- [ ] The release (published from a draft only after its assets were checked) lists the installers, both SBOMs, `SHA256SUMS` and `SHA256SUMS.sig`.
- [ ] Spot-check a download: `gh attestation verify <file> --repo surajthaqurie/kai-terminal`; on Windows, the installer's Properties → Digital Signatures; on macOS, `spctl -a -t open --context context:primary-signature -vv <dmg>`.
- [ ] From the previous version, Settings → Updates installs the new one; `update-helper.log` ends with `installed`.

If a job fails, nothing is published. Fix the cause and release a **new** version; a draft left by a failed `publish` is deleted and recreated by the next run for the same tag.
