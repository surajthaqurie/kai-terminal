# Production Release & Deployment Guide

This guide covers code signing and notarization, the release secrets, installer generation and smoke testing, GitHub Release publication, and the release checklist. Section 1.0 separates what developers, CI, the release workflow and the maintainer each need.

---

## 1. Code Signing, Notarization & Release Secrets

Every published installer is listed in a signed `SHA256SUMS` that the in-app updater checks, and is itself signed (Windows Authenticode; macOS Developer ID, notarized and stapled) once that platform has credentials. `.github/workflows/release.yml` **enforces** this: a tag build without the updater key, with a half-configured platform, or whose signature, notarization, smoke test or updater signature fails, publishes nothing.

> [!WARNING]
> **Temporary: unsigned Windows and macOS installers are allowed** (decided 2026-12-17, until the certificates exist). `KAI_ALLOW_UNSIGNED_INSTALLERS` in `release.yml` lets a platform with **no** credential ship unsigned; see section 1.0a for what it covers and how to end it.

> [!IMPORTANT]
> **Secrets security.** Certificates, passwords and private keys live only in GitHub Actions secrets of the protected `release` environment of this repository (section 1.6). Never commit them, paste them into issues or logs, or store them in the repository in any form. Every script prints a secret's *name* when it is missing or wrong, never its value. The tests use throwaway credentials generated at test time.

### 1.0 Who does what

| Role | What they need | What they do |
| :--- | :--- | :--- |
| **Developer** | Nothing secret | Builds locally (`npm run tauri build`), unsigned. `KAI_REQUIRE_SIGNING` is unset, so the signing scripts warn and continue. Runs the release tests (`npm run test:ci` includes them, with throwaway keys). |
| **CI (`ci.yml`, pull requests)** | Nothing secret | Never sees a signing secret; never depends on Apple, a timestamp server or a certificate. |
| **Release workflow (`release.yml`)** | The secrets below, through the `release` environment | On a tag `v*.*.*`, signing is required (`KAI_REQUIRE_SIGNING`, decided from the ref, cannot be switched off; for now a platform without any credential is excepted, section 1.0a). A manual run (`workflow_dispatch`) builds unsigned unless `require_signing` is ticked, and never publishes. Every job that receives a signing secret runs in the `release` environment (section 1.6) and waits for its approval. |
| **Maintainer only** | Repository admin | Obtains the certificates and the Apple account, sets the secrets and variables, keeps the updater private key, approves release deployments, tags releases, and applies the repository settings in section 1.6. The full list is the maintainer checklist in section 5.0. |

### 1.0a `KAI_REQUIRE_SIGNING`

Signing is **required** when the run is for a release tag (`GITHUB_REF` = `refs/tags/v…`) or `KAI_REQUIRE_SIGNING` is `1`/`true`/`yes`. Each script decides this on its own, so no single step can be skipped into an unsigned release:

| Script | When required and a credential is missing | When not required |
| :--- | :--- | :--- |
| `scripts/release/signing-preflight.mjs` (job `preflight`, first) | fails in a minute, naming each missing secret | warns, continues |
| `scripts/release/windows-sign.ps1` | `-Prepare` fails; `-Verify` fails if anything was not signed | builds unsigned |
| `scripts/release/macos-package.sh` | fails before anything is signed or built | builds an unsigned DMG |
| `scripts/sign-release-checksums.sh` | fails; no `SHA256SUMS` | warns; no `SHA256SUMS` |
| `scripts/release/smoke-*.{sh,ps1}` (`--require-signature`) | installer without a valid signature/notarization fails | signature not checked |

A credential set that is only *partly* configured (for example the certificate without its password) fails in every mode: it is a mistake, not a choice. Where a category has two modes (Windows: `pfx` or `azure-trusted-signing`; macOS notarization: an API key or an Apple ID), exactly one may be configured; secrets of both, or a mode variable naming something else, fail. Whether a category is configured is decided from its **secrets** only: the public settings below are repository variables, visible to every run, so a development build is not "partly configured" because a signer pin exists. The preflight also opens each `.p12`/`.pfx` with its password, checks the Apple team ID and identity agree, and derives the public half of `UPDATE_SIGNING_KEY` and compares it with the key compiled into the app.

**Exception while there are no certificates: `KAI_ALLOW_UNSIGNED_INSTALLERS`.** One line in `release.yml`'s top-level `env` (a committed setting, so changing it is a reviewed commit). When it is on and a platform (Windows, or macOS signing and notarization together) has **none** of its secrets set:

- the preflight warns instead of failing, `windows-sign.ps1` / `macos-package.sh` build that platform unsigned, its smoke tests run without the signature check, and the release notes list it under "Unsigned installers" with what users must do;
- everything else stays strict: `UPDATE_SIGNING_KEY` is still required, a partly configured platform still fails, and a manual run with `require_signing` ticked turns the exception off (it tests the full production path).

**To end it:** add a platform's secrets (section 1.0b). Its signature is required and verified from the next tag on, with no other change. Once both platforms are signed, set the value to `"0"`, so that a lost secret fails the release instead of shipping it unsigned, and put the signed wording back in `INSTALL.md`, `README.md`, `KNOWN_LIMITATIONS.md`, `SECURITY.md` and the website (`InstallBar.tsx`, `Downloads.tsx`, `Faq.tsx`).

### 1.0b Required secrets and variables (names only; never document values)

**Secrets** go in Settings → Environments → `release` → Environment secrets (not repository secrets: only jobs in the protected environment can read them). **Variables** are public settings and go in Settings → Secrets and variables → Actions → **Variables** (repository variables, because the `smoke` job, which holds no secret and runs outside the environment, reads the signer pins).

Windows, **one** of two modes (section 1.1), chosen by the variable `WINDOWS_SIGNING_MODE` (`pfx` or `azure-trusted-signing`; unset = whichever mode's secrets exist):

| Name | Kind | Mode | Contents |
| :--- | :--- | :--- | :--- |
| `WINDOWS_CERTIFICATE` | secret | pfx | Base64 of the code-signing `.pfx` |
| `WINDOWS_CERTIFICATE_PASSWORD` | secret | pfx | The `.pfx` password |
| `WINDOWS_SIGNER_THUMBPRINT` | variable | pfx | SHA-1 thumbprint (40 hex) of that certificate: what every signature must be made with |
| `AZURE_SIGNING_TENANT_ID` | secret | azure-trusted-signing | Entra tenant ID (GUID) |
| `AZURE_SIGNING_CLIENT_ID` | secret | azure-trusted-signing | Application (client) ID of the signing service principal (GUID) |
| `AZURE_SIGNING_CLIENT_SECRET` | secret | azure-trusted-signing | A client secret of that service principal |
| `AZURE_SIGNING_ENDPOINT` | variable | azure-trusted-signing | The account's regional endpoint, `https://<region>.codesigning.azure.net` |
| `AZURE_SIGNING_ACCOUNT` | variable | azure-trusted-signing | The Trusted Signing (Artifact Signing) account name |
| `AZURE_SIGNING_PROFILE` | variable | azure-trusted-signing | The certificate profile name |
| `WINDOWS_SIGNER_SUBJECT` | variable | azure-trusted-signing | The certificate subject every signature must carry, exactly as `Get-AuthenticodeSignature` prints `SignerCertificate.Subject` (`CN=…, O=…, …`) |

macOS:

| Name | Kind | Contents |
| :--- | :--- | :--- |
| `APPLE_CERTIFICATE` | secret | Base64 of the **Developer ID Application** certificate and private key, exported as `.p12` |
| `APPLE_CERTIFICATE_PASSWORD` | secret | The `.p12` export password |
| `APPLE_SIGNING_IDENTITY` | secret | `Developer ID Application: <Name> (<TEAMID>)` exactly as `security find-identity -v -p codesigning` prints it |
| `APPLE_TEAM_ID` | secret | The 10-character team ID (must match the one in `APPLE_SIGNING_IDENTITY`) |
| `APPLE_API_KEY` | secret | Notarization, **preferred**: the App Store Connect API key, the whole `AuthKey_<ID>.p8` file (an EC private key PEM) |
| `APPLE_API_KEY_ID` | secret | Its 10-character key ID |
| `APPLE_API_ISSUER` | secret | The issuer ID (GUID) shown above the key list in App Store Connect |
| `APPLE_ID` | secret | Notarization, **fallback** (only without the three API key secrets): the Apple ID e-mail of the developer account |
| `APPLE_PASSWORD` | secret | An **app-specific password** for that Apple ID (appleid.apple.com → Sign-In and Security), not the account password |

Updater: `UPDATE_SIGNING_KEY` (secret): the updater's Ed25519 private key, PKCS#8 PEM (section 1.3).

npm (optional, section 4.1): the variable `KAI_PUBLISH_NPM` = `true` turns on publishing the `kai` CLI to npm. It needs **no** secret (trusted publishing).

The workflow passes each secret only to the step that uses it. `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_KEY_PASSWORD` are **no longer used**: Kai does not use Tauri's updater plugin, so those secrets can be deleted (`workflowPolicy.test.ts` fails if a `TAURI_*` variable comes back into a workflow).

Not needed for a release, but for the weekly bundled-Node pull request (section 1.5):

| Name | Kind | Contents |
| :--- | :--- | :--- |
| `KAI_BOT_CLIENT_ID` | **variable** | Client ID of the GitHub App that opens the pull request (public, so a variable) |
| `KAI_BOT_PRIVATE_KEY` | secret | A private key (`.pem`) generated for that App |

To check what is configured without revealing anything: run the workflow by hand with `require_signing` ticked. The `preflight` job's summary lists every category as complete, missing or partial.

### 1.1 Windows code signing (Authenticode)

- **Compile, then bundle and sign (D5).** The build job compiles first (`npx tauri build --no-bundle`: the frontend build, npm scripts, cargo build scripts and proc macros) with **no** signing credential in its environment. Only the next step, "Bundle and sign", receives the Windows secrets; it compiles nothing (`npx tauri bundle` packages the already-built `kai.exe`). `windows-sign.ps1 -Prepare` sets up the selected mode and points Tauri's `bundle.windows.signCommand` at `windows-sign.ps1 -Sign %1`; the bundler then signs `kai.exe`, the NSIS installer and its uninstaller, and the MSI as it builds them, each with SHA-256 and an RFC 3161 timestamp, verified with `signtool verify /pa` **and** checked against the pinned signer. After bundling, `-Verify` checks every `.exe`/`.msi` with `Get-AuthenticodeSignature`: valid, and signed by the pinned certificate (`WINDOWS_SIGNER_THUMBPRINT`) or subject (`WINDOWS_SIGNER_SUBJECT`). Decoded credentials are deleted at the end of the step and again by an `always()` step (`-Cleanup`). The `smoke` job checks the installer and the installed `kai.exe` against the same pin.
- **Mode `pfx`.** An OV or EV code-signing certificate from a public CA, exported as `.pfx` with its private key; base64 it (`[Convert]::ToBase64String([IO.File]::ReadAllBytes('kai.pfx'))`) into `WINDOWS_CERTIFICATE`, and set `WINDOWS_SIGNER_THUMBPRINT` to its thumbprint (`Get-PfxCertificate kai.pfx | Select Thumbprint`); `-Prepare` refuses a `.pfx` whose thumbprint differs. Timestamps: `http://timestamp.digicert.com`, three attempts. Note: `signtool` takes the `.pfx` password on its command line (`/p`), visible to other processes of the runner account for the seconds a signature takes; the runner is single-use. **Since June 2023 public CAs issue code-signing keys only on hardware** (a USB token or a cloud HSM), so a *new* certificate usually cannot be exported as `.pfx`: use the next mode.
- **Mode `azure-trusted-signing`** (Azure Trusted Signing, now "Artifact Signing"; a cloud HSM, nothing to export). One-time setup (maintainer): create a Trusted Signing account and a Public Trust certificate profile (identity validation by Microsoft), create an Entra app registration (service principal) with a client secret, and give it the role **Trusted Signing Certificate Profile Signer** on the profile and nothing else. Set the three `AZURE_SIGNING_*` secrets and the four variables above (`WINDOWS_SIGNER_SUBJECT`: the subject on the profile's certificate; its certificate is renewed daily, so the subject, not a thumbprint, is pinned). `-Prepare` writes the signing metadata (`Endpoint`, `CodeSigningAccountName`, `CertificateProfileName`, and `ExcludeCredentials` so only the environment credential is tried), downloads the signing client (NuGet `Microsoft.ArtifactSigning.Client` 1.0.151, **SHA-256 pinned** in `windows-sign.ps1`, refused otherwise), and checks that the .NET 10 runtime the client's `Azure.CodeSigning.Dlib.dll` needs is installed. Each file is signed with `signtool sign /fd SHA256 /tr http://timestamp.acs.microsoft.com /td SHA256 /dlib … /dmdf …`. The client secret reaches only the bundle-and-sign step, as an environment variable (never on a command line). **Not verified on a real account yet**: the mode is tested with stand-ins (`releaseSigning.test.ts`), and the client package ships x64 and x86 builds only, so the Windows ARM64 leg runs the x64 `signtool` under emulation and needs the x64 .NET 10 runtime there; check the first run.
- **Why not OIDC (azure/login) for Azure.** A job with `id-token: write` lets **every** step mint OIDC tokens, including the compile step's third-party build code, and those tokens are accepted by whatever trusts this repository's workflows (Azure federated credentials, npm trusted publishing). A client secret given to one step only is the narrower exposure here; moving to OIDC needs a separate bundle-only job (download the compiled binary, sign, upload), which is the recommended follow-up once the mode works.
- **SmartScreen.** A newly signed publisher may still see a SmartScreen reputation prompt until downloads build reputation; signing makes the publisher name show and removes "Unknown publisher".

### 1.2 macOS code signing & notarization

- **How it is signed** (`scripts/release/macos-package.sh`, called after Tauri builds only the `.app`):
  1. a temporary keychain with a random password, the `.p12` imported, partition list set, added to the search list (restored afterwards; the keychain and decoded certificate are deleted on every exit);
  2. every nested Mach-O signed deepest-first (the bundled Node.js with `src-tauri/macos/node.entitlements`, which grants only the JIT entitlements V8 needs), then the `.app`, all with the hardened runtime (`--options runtime`) and a secure timestamp;
  3. `codesign --verify --deep --strict`, a check that the hardened runtime and team ID are set;
  4. the `.app` notarized (`notarytool submit --wait --keychain-profile`, credentials stored once in the temporary keychain, see below) and stapled;
  5. only then the DMG built **from the stapled app**, signed, notarized and stapled;
  6. the DMG mounted and the app inside checked again: signature, staple, and `spctl` reporting "Notarized Developer ID".
  A rejected notarization prints Apple's log (`notarytool log`) and fails the job.
- **Why it changed.** The previous workflow signed `kai.app` *after* the DMG had been built, then notarized the DMG, which still held the unsigned app. The published v0.2.3 DMG is unsigned and not notarized (checked: no code signature in the image, `CodeSignatureOffset` 0).
- **Certificate.** In the Apple Developer account (paid membership), create a **Developer ID Application** certificate; export it with its private key from Keychain Access as `.p12`; `base64 -i kai.p12 | pbcopy` into `APPLE_CERTIFICATE`.
- **Notarization credentials.** Preferred: an **App Store Connect API key** (Users and Access → Integrations → Team Keys, role Developer): `APPLE_API_KEY` (the `.p8` file's contents), `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`. `macos-package.sh` writes the key to a 0600 file in its private work folder, runs `notarytool store-credentials --key <file> --key-id … --issuer …`, and deletes the file: no secret appears on a command line. Fallback: `APPLE_ID` + an app-specific `APPLE_PASSWORD` + `APPLE_TEAM_ID`. With that one, `notarytool store-credentials --password` has the app-specific password **on its command line** for the second it runs (visible to other processes of the runner account; the runner is single-use); later `notarytool` calls use the keychain profile. Configure one of the two; both, or a partial set, fails the preflight.

### 1.3 In-app update signing (`UPDATE_SIGNING_KEY`)

The in-app updater installs an update only when all of these hold (see `SECURITY.md`, "Updater integrity"):

1. `SHA256SUMS.sig` is a valid Ed25519 signature of `SHA256SUMS` by the key compiled into the running app (`src-tauri/update-public-key.hex`);
2. the downloaded installer's SHA-256 is the one `SHA256SUMS` lists for its name;
3. the version in that **signed name** equals the release tag and is strictly newer than the running app (an old, validly signed installer re-published under a newer tag is refused);
4. the installer still has that hash when the background helper runs it (the helper re-checks it, and on Windows holds the file open read-only from the check through the install).

The `publish` job creates `SHA256SUMS` and `SHA256SUMS.sig` (`scripts/sign-release-checksums.sh`), then checks them independently with OpenSSL (`scripts/release/verify-release-signing.sh`: signature against the compiled-in key, every uploaded installer listed once with a matching hash and the release version). A missing key, a key that does not match the app, or any mismatch fails the job before anything is uploaded.

`SHA256SUMS` has one line per installer, `<sha256>  <file name>` (hex, **two spaces**, the bare file name), sorted by name. `sign-release-checksums.sh` writes these lines itself rather than taking `sha256sum`'s output, because that varies (Git Bash's `sha256sum` writes `<sha256> *<name>`, binary mode). The app also accepts the `*<name>` form, so a hand-made list in either form verifies; the published one is always the two-space form (`signReleaseChecksums.test.ts`).

Before that, the `updater-interop` job (Phase 3, CI2-06; `publish` needs it) signs a stand-in file with the same secret through the same script and runs the **app's own verifier** on the result (`src-tauri/tests/update_verify.rs`, `verifies_the_openssl_signed_release_files`, with the compiled-in key): OpenSSL's signature, the script's file format and the ring code the app ships must agree, or nothing is published. It runs in the `release` environment, so a run that environment does not admit never receives the key. ci.yml runs the same test on every push with a throwaway key. To run it locally on Linux or WSL:

```bash
openssl genpkey -algorithm ED25519 -out /tmp/k.pem
openssl pkey -in /tmp/k.pem -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n' > /tmp/k.hex
mkdir -p /tmp/a && echo stand-in > /tmp/a/kai_0.0.0_amd64.deb
UPDATE_SIGNING_KEY="$(cat /tmp/k.pem)" bash scripts/sign-release-checksums.sh /tmp/a /tmp/signed /tmp/k.hex
KAI_TEST_SIGNED_RELEASE_DIR=/tmp/signed KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE=/tmp/k.hex \
  cargo test --locked --features gui-test --manifest-path src-tauri/Cargo.toml --test update_verify -- --ignored --exact verifies_the_openssl_signed_release_files
```

- **Secret format, exactly:** the file `openssl genpkey -algorithm ED25519` writes: `-----BEGIN PRIVATE KEY-----`, one base64 line, `-----END PRIVATE KEY-----`. Refused, with a specific message and never echoing the key: a passphrase-protected key (store `openssl pkey -in key.pem -out plain.pem`), an OpenSSH key, a public key or raw seed, a PEM pasted as one line. Windows line endings are fine.
- **Setting it:** `gh secret set UPDATE_SIGNING_KEY --env release < update-signing-key.pem` (an **environment** secret of `release`, section 1.6; or Settings → Environments → `release` → Add environment secret, pasting the whole file). First check the pair matches the app: `openssl pkey -in update-signing-key.pem -pubout -outform DER | tail -c 32 | od -An -tx1 | tr -d ' \n'` must print exactly the contents of `src-tauri/update-public-key.hex`. Then `npm run release:check` must no longer report it missing, and a `preflight_only` run (section 5) must pass, which checks the value; only then remove the local copy (keep an offline backup, see below).
- **Current state (2026-12-18):** the key was rotated for v0.2.4. v0.2.3 embeds public key `b4bc14a7…79b9`; its private key could not be found, so it is treated as lost. `update-public-key.hex` is now `e9f80f38…797b`, and `UPDATE_SIGNING_KEY` must hold its private half. v0.2.3 users install v0.2.4 once by hand (the release notes and `CHANGELOG.md` say so); from v0.2.4 on, updates install in-app. Rotate again only as a planned rotation (below).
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
- **Check a published release** against the key shipped in the app: download the installers, `SHA256SUMS` and `SHA256SUMS.sig`, then `KAI_RELEASE_VERSION=<version> bash scripts/release/verify-release-signing.sh <installers folder> <folder with the two files> src-tauri/update-public-key.hex`. Without the repository: the release notes print the public key as PEM; save it as `kai-release-key.pem` and run `openssl pkeyutl -verify -pubin -inkey kai-release-key.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig` (OpenSSL 3; "Signature Verified Successfully"), then `sha256sum --check --ignore-missing SHA256SUMS`.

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

- **The `release` environment, with protection rules: MANDATORY** (D3). Settings → Environments → New environment `release`:
  - **Required reviewers**: at least one maintainer (with "Prevent self-review" if there is more than one). Every job that receives a signing secret waits for this approval: `preflight` and the Windows/macOS `build` legs (when signing is required), `updater-interop`, `publish` and `npm-publish`. One approval screen lists all jobs waiting at that moment, so a release needs about three approvals (preflight; the signing builds and updater-interop; publish and npm-publish).
  - **Deployment branches and tags: "Selected branches and tags"**, with the tag rule `v*` and the default branch (`main`). A run from any other branch or tag cannot enter the environment and so never receives a secret; the default branch is allowed only for the manual `require_signing` check run (section 5).
  - **Environment secrets**: every signing secret of section 1.0b lives here, **not** as repository secrets (delete any repository-level copy). Repository variables stay repository variables.
  - "Allow administrators to bypass configured protection rules" off, if the plan offers it.
  `workflowPolicy.test.ts` fails if a job that reads a signing secret does not declare the environment, or a job that may mint an OIDC token is outside it.
- **Immutable releases** (Settings → General → Releases): a published release's assets and tag can no longer be changed. The `publish` job already refuses to touch a published release; v0.2.3 was re-uploaded five times from different commits before this.
- **Tag protection / rulesets** for `v*`: only maintainers may create release tags; tags cannot be moved or deleted.
- **Branch protection** on the default branch (required reviews and CI). The release gate refuses a tag whose commit is not on the default branch.
- **Actions → General → Workflow permissions: "Read repository contents"**. Every workflow declares its own permissions (read-only, with write only in `release.yml`'s `publish`; `workflowPolicy.test.ts` enforces it), but a read-only default protects any workflow added later.
- **Required status checks** for the default branch: the ci.yml jobs, including both `End-to-end UI` legs (Linux and Windows are blocking since Phase 3), `Dependency Security Audit` (cargo-audit, cargo-deny, npm audit), `ESLint` (also the IPC contract and the scripts' format check) and `Website build`. A job name change needs the rule updated.
- `scripts/repoint-tag.sh` (moving a release tag after a failed build) refuses a tag that has a published release, asking GitHub's API (read-only), and a tag whose run would fail at the signing preflight (`npm run release:check`); see section 5. `npm run release:check` also warns while the `release` environment has no required reviewers or admits every branch. With a tag ruleset that blocks moving tags, it fails at the push, which is the intended outcome for anything published.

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
| **Windows** | Detached helper re-checks the installer's SHA-256 while holding it open read-only; if the running `kai.exe` is Authenticode-signed, requires a valid signature by the same publisher (certificate subject); runs the `.exe` (NSIS) or `.msi` silently, deletes it and reopens Kai |
| **macOS** | Helper re-checks the `.dmg`'s SHA-256 and copies the `.app` out; if the running app has a Developer ID, requires `codesign --verify --deep --strict`, the same TeamIdentifier and `spctl --assess` before it clears the quarantine flag and swaps the app; reopens Kai |
| **Linux** | `.deb` and `.rpm` (Fedora/RHEL/openSUSE, detected from `/etc/os-release`): as root (`pkexec`), copied into a root-only folder, checked there, installed from the copy (`apt-get`/`dpkg`; `dnf`, `zypper` or `rpm -U`). AppImage: checked, then replaced in place |

A running Kai **without** a platform signature (every unsigned release, local builds) cannot pin a publisher: its helper logs `note: … checked against the signed SHA256SUMS (Ed25519) only` and installs on the Ed25519 check alone. Releases are offered by semver precedence (`1.0.0-rc.1` < `1.0.0`); a tag with a suffix (`-rc.1`) is published as a GitHub **pre-release**, never "latest", and only an install that is itself a pre-release is offered pre-releases (it asks `/releases`, a stable install `/releases/latest`; the backend applies the same rule to the signed installer name).

Before anything runs, the download is verified (section 1.3): no valid `SHA256SUMS`/`SHA256SUMS.sig`, a hash mismatch, a signed name whose version differs from the tag, or a version that is not newer is refused, the file is deleted and the user is pointed to the release page. Installers are saved in a per-user folder (`%LOCALAPPDATA%\kai\updates`, `~/Library/Caches/kai/updates`, `$XDG_CACHE_HOME/kai/updates` or `~/.cache/kai/updates`), not the shared temp directory.

The helper writes what happened to `update-helper.log` in that folder: `verified; installing`, then `installed`, `refused: …` (the file changed after verification or is missing, or its platform signature is invalid or by another publisher) or `failed: …` (with the installer's exit code). After the restart Kai reports whether the update applied. A failed MSI install rolls back; an interrupted NSIS install, DMG swap or AppImage replacement is not transactional and can leave a partly updated copy, which running the installer from the release page repairs.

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

1. **signature** (when that platform must be signed, section 1.0a): Authenticode valid **and by the pinned signer** (`WINDOWS_SIGNER_THUMBPRINT` or `WINDOWS_SIGNER_SUBJECT`), for the installer and the installed `kai.exe`; on macOS the DMG and app signed, notarized, stapled, and accepted by Gatekeeper (`spctl`) as "Notarized Developer ID", with the quarantine flag set as a browser would;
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

### 4.1 npm (the `kai` CLI, opt-in)

With the repository variable `KAI_PUBLISH_NPM` = `true`, a tag release also publishes the npm package `kai-terminal` (the `kai` CLI):

- `npm-pack` (no credentials, no OIDC permission): checks out the tag, requires `package.json`'s version to equal the tag, `npm ci`, `npm pack` (its `prepack` builds the CLI), uploads the tarball.
- `npm-publish` (after `publish`, in the `release` environment, `id-token: write`): downloads that tarball, checks its version again and that npm is 11.5.1 or newer, and runs `npm publish <tarball> --provenance --access public --ignore-scripts` (dist-tag `next` for a pre-release, `latest` otherwise). It installs nothing and runs no package code: npm exchanges the job's OIDC token for a one-off publish credential (**trusted publishing**); no npm token is stored anywhere.
- **One-time setup (maintainer):** on npmjs.com, package `kai-terminal` → Settings → Trusted publishing → GitHub Actions: owner `surajthaqurie`, repository `kai-terminal`, workflow file `release.yml`, environment `release`. Then (recommended) Settings → Publishing access → "Require two-factor authentication and disallow tokens". The first publish of a package name that does not exist yet cannot use trusted publishing: publish that first version by hand with 2FA, then configure the trusted publisher. Finally set `KAI_PUBLISH_NPM` = `true`.

---

## 5. Production Release Checklist

### 5.0 Maintainer-only items (none of these can be done from the repository's files)

Credentials and keys:

- [ ] **Updater key.** `UPDATE_SIGNING_KEY` in the `release` environment is the private half of `src-tauri/update-public-key.hex` (`e9f80f38…797b` since v0.2.4; the v0.2.3 key `b4bc14a7…` was treated as lost, section 1.3), and an offline backup of it exists.
- [ ] **Windows certificate** (not needed while unsigned installers are allowed, section 1.0a): a `pfx` (with `WINDOWS_SIGNER_THUMBPRINT`) or, for any certificate bought now, Azure Trusted Signing (account, validated certificate profile, service principal with only the Certificate Profile Signer role; `AZURE_SIGNING_*` secrets and variables, `WINDOWS_SIGNER_SUBJECT`). Optionally set `WINDOWS_SIGNING_MODE`.
- [ ] **Apple** (not needed while unsigned installers are allowed, section 1.0a): paid developer membership; Developer ID Application certificate (`APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, `APPLE_TEAM_ID`); an App Store Connect API key for notarization (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`), or an Apple ID with an app-specific password.
- [ ] **All signing secrets in the `release` environment**, none left as repository secrets; the unused `TAURI_SIGNING_PRIVATE_KEY`/`TAURI_KEY_PASSWORD` removed.
- [ ] **npm** (only if `KAI_PUBLISH_NPM` will be `true`): trusted publisher configured on npmjs.com (section 4.1).
- [ ] **Bundled Node.js bot**: the GitHub App, `KAI_BOT_CLIENT_ID` variable and `KAI_BOT_PRIVATE_KEY` secret (section 1.5).

GitHub settings (section 1.6):

- [ ] `release` environment: required reviewers; deployments only from `v*` tags and the default branch; environment secrets.
- [ ] Immutable releases on.
- [ ] Tag ruleset for `v*`: creation limited to maintainers; no update, no deletion.
- [ ] Branch protection on the default branch with required reviews and the required status checks.
- [ ] Actions → General → Workflow permissions: "Read repository contents" (read-only default token).

Maintainer-only steps below are marked **(maintainer)**.

Before tagging:

- [ ] **(maintainer) Release check:** `npm run release:check` (or `npm run release:check -- v<version>`) from the commit you will tag. It asks the GitHub API, read-only, everything the release run would otherwise find out only after the tag is pushed, and applies the preflight's own rules (`signing-preflight.mjs`) with a tag's requirement: which signing secrets exist in the `release` environment (names only), the environment's protection rules, the sign-in app variable, that the tag is `v<package.json version>` with no published release, and that the commit is on the default branch with a green CI run. It also warns about settings other workflows need (the Bundled Node.js bot, section 1.5). Exit code 0 ready, 1 not ready (each problem named), 2 could not check. It needs a token with admin access to the repository: `GH_TOKEN`, `gh auth login`, or the github.com credential Git already stores; the token is never printed.
- [ ] **(maintainer) Secret values:** GitHub never shows a secret's value, so the check above cannot tell a wrong `UPDATE_SIGNING_KEY` from the right one. Run `release.yml` by hand from the default branch with **`preflight_only`** ticked (Actions → Release Packages → Run workflow, or `gh workflow run release.yml -f preflight_only=true`) and approve its `release` deployment: the real preflight runs on the real values, in the `release` environment, with a tag's rules (unsigned platforms allowed as on a tag, the updater key required and matched against the app's public key). Every other job is skipped: nothing is built or published.
- [ ] **(maintainer) Full signing path** (only once both platforms have certificates; while unsigned installers are allowed, section 1.0a, it cannot pass, because it requires every certificate): run `release.yml` by hand with `require_signing` ticked, and approve its `release` deployments; the `preflight` summary must show all four categories complete (with their modes), and the run must pass build, smoke and updater-interop (it never publishes).
- [ ] **(maintainer) Repository settings** in section 1.6 applied (the `release` environment, immutable releases, tag ruleset).
- [ ] **Quality checks:** `npm run check`; `cargo test --no-default-features --manifest-path src-tauri/Cargo.toml --lib`; `cargo test --no-default-features --manifest-path src-tauri/Cargo.toml --test pty_integration_tests`.
- [ ] **GUI-feature security tests:** `npm run build`, then `cargo test --features gui-test --manifest-path src-tauri/Cargo.toml --test window_acl --test update_verify --test update_flow`, and `cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`.
- [ ] **CI is green for the commit, on the default branch:** the release `gate` refuses a tag otherwise (it waits up to 30 minutes for a running CI).
- [ ] **Docs match the code:** `SECURITY.md` (CSP, capability lists, secrets piped on stdin, network contacts), `KNOWN_LIMITATIONS.md`, the "what runs while idle" table in `ARCHITECTURE.md`.
- [ ] **Bundle size budget:** after `npm run build`, `npm run check:bundle`.
- [ ] **Bundled Node.js current:** merge or consider any open "bundle Node.js" pull request (section 1.5).
- [ ] **Version:** `npx changeset version`, then `npm run version:sync`; add the release title to `kai-website/scripts/release-titles.json`.
- [ ] **Website data:** `node kai-website/scripts/sync-changesets.mjs && node kai-website/scripts/sync-docs.mjs`, then `npm run build:website`.
- [ ] **(maintainer) Tag a NEW version** and push it. Never re-tag or re-release a published version: the `publish` job refuses, and installed apps may already have seen it. A release candidate is tagged `v<version>-rc.<n>` (published as a pre-release, never "latest"; npm dist-tag `next`).
  ```bash
  git tag v0.2.4
  git push origin v0.2.4
  ```
- [ ] **(maintainer) Approve the `release` deployments** when the run asks (preflight; signing builds and updater-interop; publish and npm-publish).

After the run:

- [ ] Every job is green: preflight, gate, six builds, eleven smoke tests, updater-interop, publish (and npm-pack, npm-publish when `KAI_PUBLISH_NPM` is `true`).
- [ ] The release (published from a draft only after its assets were checked) lists the installers, both SBOMs, `SHA256SUMS` and `SHA256SUMS.sig`.
- [ ] Spot-check a download: `gh attestation verify <file> --repo surajthaqurie/kai-terminal`; on Windows, the installer's Properties → Digital Signatures; on macOS, `spctl -a -t open --context context:primary-signature -vv <dmg>`.
- [ ] **N-1 → N on real machines** (D7; CI covers only Linux AppImage offline, see below): on Windows (NSIS, and MSI if used), macOS (Apple Silicon or Intel) and one Linux package type, start from the PREVIOUS release installed from its release page, then Settings → Updates → install. Kai must restart on the new version and `update-helper.log` (section 3) must end with `installed`; once the running version is signed, it must also show the signature line (`Authenticode signature valid, …` / `code signature valid, team …`). Do this with the previous version, not a local build: it is the code that users run.

What automated tests cover of N-1 → N: `update_flow.rs` `updates_n_minus_1_to_n_from_a_signed_local_release` (ci.yml, Linux) runs the app's whole path after its HTTP requests on a release signed by `sign-release-checksums.sh` (URL and name checks, signature, signed version and pre-release rule, streamed hash into the private folder, launch gate, the real AppImage helper replacing a running N-1 and starting N). The helpers themselves are tested on stand-ins (`updater.rs`: Windows on real Authenticode-signed system files; macOS with stub `hdiutil`/`codesign`/`spctl`/`xattr`, on Linux; `.deb`/`.rpm` with stub `pkexec` and package managers). Not covered: the GitHub API and asset redirects (`reqwest`), the frontend's asset choice against a live release, and real `.msi`/NSIS/`.dmg`/`.deb`/`.rpm` installs: that is the checklist step above.

If a job fails, nothing is published. Fix the cause and release a **new** version; a draft left by a failed `publish` is deleted and recreated by the next run for the same tag. To rebuild the same version after a failure that published nothing, `npm run release:repoint -- v<version> --yes` moves the tag to the fixed commit: it asks GitHub first and **refuses** when the tag has a published release (only none or a draft is allowed). If GitHub cannot be asked (offline, rate limit, an origin that is not GitHub), it refuses too; `--assume-no-release` overrides that one case, after you checked the releases page yourself, and never overrides a release GitHub reports as published. It then runs the release check on the secrets and settings (`check-release-config.mjs --config-only`) and **refuses** to move the tag while the run would fail at its preflight (a missing secret is fixed in GitHub's settings, not by moving the tag again). When that check cannot run (no token, offline), it refuses too; `--skip-config-check` overrides that, after you checked section 1 yourself.
