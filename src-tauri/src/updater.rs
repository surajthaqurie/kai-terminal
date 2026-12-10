use crate::error::TerminalError;
#[cfg(feature = "tauri")]
use crate::update_verify;
use std::path::{Path, PathBuf};
#[cfg(feature = "tauri")]
use tauri::{AppHandle, Emitter};

/// Allow-listed hosts for update installer downloads.
///
/// `browser_download_url` values from the GitHub Releases API are
/// `https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`
/// which redirect to `objects.githubusercontent.com` (via
/// `release-assets.githubusercontent.com`). Only these hosts may ever be
/// fetched — never arbitrary user input.
const ALLOWED_UPDATE_HOSTS: &[&str] = &[
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

const UPDATE_RELEASE_PREFIX: &str =
    "https://github.com/surajthaqurie/kai-terminal/releases/download/";

/// Installer extensions we know how to launch per OS.
const ALLOWED_UPDATE_EXTENSIONS: &[&str] = &["exe", "msi", "dmg", "deb", "AppImage", "appimage"];

#[derive(Debug, Clone, serde::Serialize)]
pub struct UpdateLaunchResult {
    pub message: String,
    /// True when a background helper installs after Kai exits and reopens it.
    /// False when the installer was opened for the user to finish by hand.
    pub unattended: bool,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct UpdateDownloadResult {
    pub path: String,
    pub filename: String,
    pub bytes: u64,
}

#[derive(Debug, Clone, serde::Serialize)]
#[cfg(feature = "tauri")]
struct UpdateProgressEvent {
    received: u64,
    total: Option<u64>,
}

/// Pure validation for an update asset URL (unit-tested, no I/O).
pub fn validate_update_asset_url(url: &str) -> Result<(), TerminalError> {
    if url.is_empty() || url.len() > 2048 {
        return Err(TerminalError::IoError(
            "Refusing to download an update from an invalid URL.".to_string(),
        ));
    }
    if url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(TerminalError::IoError(
            "Refusing to download an update URL with whitespace or control characters.".to_string(),
        ));
    }
    // Parse host without extra deps.
    let host = url
        .strip_prefix("https://")
        .and_then(|rest| rest.split('/').next())
        .unwrap_or("");
    // Compare the lowercased host in BOTH checks below: a mixed-case
    // `GitHub.com` is the same host to the HTTP client, so it must not slip past
    // the repo-prefix guard that only a literal `github.com` triggered.
    let host_lc = host.to_lowercase();
    if host.is_empty() || !ALLOWED_UPDATE_HOSTS.contains(&host_lc.as_str()) {
        return Err(TerminalError::IoError(
            "Refusing to download an update from an untrusted host.".to_string(),
        ));
    }
    if host_lc == "github.com" && !url.starts_with(UPDATE_RELEASE_PREFIX) {
        return Err(TerminalError::IoError(
            "Refusing to download an update outside the Kai Terminal releases page.".to_string(),
        ));
    }
    Ok(())
}

/// Pure filename guard: no directories, no traversal, known installer ext.
pub fn sanitize_update_filename(filename: &str) -> Result<String, TerminalError> {
    let trimmed = filename.trim();
    if trimmed.is_empty() || trimmed.len() > 256 {
        return Err(TerminalError::IoError(
            "Refusing to download an update with an invalid filename.".to_string(),
        ));
    }
    if trimmed.contains('\0')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(TerminalError::IoError(
            "Refusing to download an update with an unsafe filename.".to_string(),
        ));
    }
    let ext_ok = ALLOWED_UPDATE_EXTENSIONS
        .iter()
        .any(|ext| trimmed.ends_with(&format!(".{ext}")));
    if !ext_ok {
        return Err(TerminalError::IoError(format!(
            "Refusing to download an update file with an unsupported extension: {trimmed}"
        )));
    }
    Ok(trimmed.to_string())
}

/// Where update installers (and the install helper script) are written: a
/// per-user directory, never the shared OS temp dir.
///
/// The old location, `<temp>/kai-update-<asset>`, was a predictable name in a
/// directory other local users can write to (`/tmp` on Linux): a pre-planted
/// symlink redirected the download, and the file could be swapped between the
/// download and the root-level `pkexec` install. A private directory (0700 on
/// Unix; the per-user profile on Windows) removes both.
pub fn update_download_dir() -> PathBuf {
    #[cfg(not(target_os = "windows"))]
    let home = std::env::var_os("HOME").map(PathBuf::from);
    #[cfg(target_os = "windows")]
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    #[cfg(target_os = "macos")]
    let base = home.map(|h| h.join("Library").join("Caches"));
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let base = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| home.map(|h| h.join(".cache")));
    base.unwrap_or_else(std::env::temp_dir)
        .join("kai")
        .join("updates")
}

/// Creates [`update_download_dir`] if needed, owner-only on Unix, and returns it.
pub fn ensure_update_download_dir() -> std::io::Result<PathBuf> {
    let dir = update_download_dir();
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(dir)
}

#[cfg_attr(not(feature = "tauri"), allow(dead_code))]
fn update_temp_path(filename: &str) -> PathBuf {
    update_download_dir().join(format!("kai-update-{filename}"))
}

/// Prefix marking files this updater downloaded. Cleanup only ever touches
/// these names — never anything else in the shared temp dir.
const UPDATE_TEMP_PREFIX: &str = "kai-update-";

/// True when `path` is exactly where `download_update_asset_cmd` writes an
/// installer: `kai-update-<asset>` directly inside the OS temp dir, where
/// `<asset>` is a safe release-asset filename (see [`sanitize_update_filename`]).
///
/// Compares whole path components, not strings: on Windows `temp_dir()`
/// keeps a trailing `\` while `Path::parent()` drops it, so a string
/// `starts_with` check rejected every freshly downloaded installer with
/// "Update installer not found". The expected path is rebuilt from the asset
/// name alone — never from the on-disk name, which already carries the
/// prefix — so the prefix is not appended a second time.
#[cfg_attr(not(feature = "tauri"), allow(dead_code))]
fn is_update_download_path(path: &Path) -> bool {
    let name = match path.file_name().and_then(|n| n.to_str()) {
        Some(name) => name,
        None => return false,
    };
    let asset = match name.strip_prefix(UPDATE_TEMP_PREFIX) {
        Some(asset) => asset,
        None => return false,
    };
    // Exactly one prefix: a name that is itself prefixed again never came
    // from `download_update_asset_cmd`.
    if asset.starts_with(UPDATE_TEMP_PREFIX) {
        return false;
    }
    match sanitize_update_filename(asset) {
        Ok(safe) => path == update_temp_path(&safe),
        Err(_) => false,
    }
}

/// Best-effort sweep of leftover update installers in the OS temp dir.
///
/// Runs on every app start (background thread) and after each install, on
/// every OS. Files younger than `max_age_secs` are kept: the installer may
/// still be running right after launch (Windows locks a running `.exe`, so
/// an immediate delete fails there and the next start finishes the job).
/// Returns the number of files removed. Never fails — I/O errors are simply
/// skipped so a locked or vanishing file can never break startup/update.
pub fn cleanup_stale_update_downloads(max_age_secs: u64) -> usize {
    // The private directory, plus the shared temp dir where older versions left theirs.
    sweep_update_dir(&update_download_dir(), max_age_secs)
        + sweep_update_dir(&std::env::temp_dir(), max_age_secs)
}

fn sweep_update_dir(dir: &Path, max_age_secs: u64) -> usize {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(_) => return 0,
    };
    let now = std::time::SystemTime::now();
    let mut removed = 0;
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.starts_with(UPDATE_TEMP_PREFIX) {
            continue;
        }
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let old_enough = match path.metadata().and_then(|m| m.modified()) {
            Ok(modified) => now
                .duration_since(modified)
                .map(|age| age.as_secs() >= max_age_secs)
                .unwrap_or(true),
            Err(_) => true,
        };
        if old_enough && std::fs::remove_file(&path).is_ok() {
            removed += 1;
        }
    }
    removed
}

/// Release assets that carry the signed checksums (see `update_verify`).
#[cfg(feature = "tauri")]
const UPDATE_CHECKSUMS_NAME: &str = "SHA256SUMS";
#[cfg(feature = "tauri")]
const UPDATE_SIGNATURE_NAME: &str = "SHA256SUMS.sig";

/// Installers this process downloaded AND verified, with the digest they were
/// verified against. `launch_update_installer_cmd` runs nothing that is not here.
#[cfg(feature = "tauri")]
fn verified_installers() -> &'static std::sync::Mutex<std::collections::HashMap<PathBuf, [u8; 32]>>
{
    static VERIFIED: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<PathBuf, [u8; 32]>>,
    > = std::sync::OnceLock::new();
    VERIFIED.get_or_init(Default::default)
}

#[cfg(feature = "tauri")]
fn update_error(message: impl std::fmt::Display) -> TerminalError {
    TerminalError::IoError(message.to_string())
}

/// Message shown when an update cannot be verified. It always ends with the way
/// out: the release page, where the user can inspect and install by hand.
#[cfg(feature = "tauri")]
fn unverified_update(reason: impl std::fmt::Display) -> TerminalError {
    update_error(format!(
        "The update was not installed because it could not be verified: {reason}. \
         Nothing was run. You can download it from the release page instead."
    ))
}

#[cfg(feature = "tauri")]
/// Final step of a download: the bytes that arrived (`actual`, hashed while
/// streaming into `part`) must equal the digest the release signed for this
/// file. Only then is `part` renamed to `dest` and recorded as launchable; any
/// mismatch deletes `part` and records nothing.
pub fn finalize_verified_download(
    part: &Path,
    dest: &Path,
    expected: &[u8; 32],
    actual: &[u8; 32],
) -> Result<(), TerminalError> {
    if let Err(e) = update_verify::check_digest(expected, actual) {
        let _ = std::fs::remove_file(part);
        return Err(unverified_update(e));
    }
    std::fs::rename(part, dest)
        .map_err(|e| update_error(format!("Update download failed to finish: {e}")))?;
    if let Ok(mut verified) = verified_installers().lock() {
        verified.insert(dest.to_path_buf(), *actual);
    }
    Ok(())
}

#[cfg(feature = "tauri")]
/// Gate in front of every installer launch: `path` must have been verified by
/// [`finalize_verified_download`] in this session AND still hash to that value
/// (re-read from disk right now, so a file swapped or edited after verification
/// is refused and deleted). Returns the verified digest, which the install
/// helper checks once more right before it installs.
pub fn ensure_installer_verified(path: &Path) -> Result<[u8; 32], TerminalError> {
    let expected = verified_installers()
        .lock()
        .ok()
        .and_then(|v| v.get(path).copied());
    let Some(expected) = expected else {
        return Err(unverified_update(
            "this installer was not downloaded and verified by this session",
        ));
    };
    let still_verified = update_verify::sha256_file(path)
        .and_then(|actual| update_verify::check_digest(&expected, &actual));
    if let Err(e) = still_verified {
        let _ = std::fs::remove_file(path);
        if let Ok(mut v) = verified_installers().lock() {
            v.remove(path);
        }
        return Err(unverified_update(e));
    }
    Ok(expected)
}

/// Fetches a small release asset (`SHA256SUMS`, its signature) into memory.
#[cfg(feature = "tauri")]
async fn fetch_small_asset(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, TerminalError> {
    use futures_util::StreamExt;
    validate_update_asset_url(url)?;
    let resp = client
        .get(url)
        .header("User-Agent", "kai-terminal-updater")
        .send()
        .await
        .map_err(|e| unverified_update(format!("could not fetch {url}: {e}")))?;
    if !resp.status().is_success() {
        return Err(unverified_update(format!(
            "this release has no signed checksums (HTTP {} for {})",
            resp.status().as_u16(),
            url.rsplit('/').next().unwrap_or(url)
        )));
    }
    let mut body: Vec<u8> = Vec::new();
    let mut stream = resp.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| unverified_update(format!("download failed: {e}")))?;
        if body.len() + chunk.len() > update_verify::MAX_CHECKSUMS_BYTES {
            return Err(unverified_update("the checksum file is unexpectedly large"));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Downloads a release installer into the private update directory and verifies it.
///
/// Verification happens BEFORE the file is made available for launch:
/// 1. the release tag must be strictly newer than the running version (an early,
///    cheap refusal; the tag itself is not signed, see step 2);
/// 2. `SHA256SUMS` and `SHA256SUMS.sig` are fetched from the same release and the
///    signature must verify against the public key compiled into the app; the
///    version in the SIGNED installer name must equal the tag's and be strictly
///    newer, so a validly signed OLD installer re-published under a new tag is
///    refused (`update_verify::check_update_version`);
/// 3. the installer streams to a `.part` file inside the owner-only directory while
///    it is hashed and size-capped; every redirect hop must stay on https and an
///    allow-listed host;
/// 4. only if the hash equals the signed value for this exact file name is the
///    file renamed into place and recorded as launchable. Anything else deletes it.
///
/// Emits `kai-update-progress` events (`{ received, total }`) for the progress bar.
/// Validation runs first: the URL reaches a native HTTP client, so arbitrary
/// input must never get here.
#[cfg(feature = "tauri")]
#[tauri::command]
pub async fn download_update_asset_cmd(
    app: AppHandle,
    url: String,
    filename: String,
) -> Result<UpdateDownloadResult, TerminalError> {
    use futures_util::StreamExt;
    use std::io::Write;

    validate_update_asset_url(&url)?;
    let safe_name = sanitize_update_filename(&filename)?;

    // 1. No downgrades and no replays of older (validly signed) releases.
    let tag = update_verify::release_tag(&url)
        .ok_or_else(|| update_error("Refusing an update URL that is not a release download."))?;
    if !update_verify::is_strictly_newer(tag, env!("CARGO_PKG_VERSION")) {
        return Err(update_error(format!(
            "Refusing to install {tag}: it is not newer than the running version ({}).",
            env!("CARGO_PKG_VERSION")
        )));
    }

    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= 10 {
                attempt.error("too many redirects")
            } else if update_verify::redirect_allowed(
                attempt.url().scheme(),
                attempt.url().host_str(),
                ALLOWED_UPDATE_HOSTS,
            ) {
                attempt.follow()
            } else {
                attempt.error("redirect to a location that is not allowed")
            }
        }))
        .timeout(std::time::Duration::from_secs(600))
        .build()
        .map_err(|e| update_error(format!("Update download failed to start: {e}")))?;

    // 2. Signed checksums first: nothing is downloaded for a release we cannot verify.
    let public_key = update_verify::embedded_public_key()
        .ok_or_else(|| unverified_update(update_verify::UpdateVerifyError::NoPublicKey))?;
    let (sums_url, sig_url) = (
        update_verify::companion_url(&url, UPDATE_CHECKSUMS_NAME),
        update_verify::companion_url(&url, UPDATE_SIGNATURE_NAME),
    );
    let (Some(sums_url), Some(sig_url)) = (sums_url, sig_url) else {
        return Err(unverified_update("no checksum location for this release"));
    };
    let checksums = fetch_small_asset(&client, &sums_url).await?;
    let signature = fetch_small_asset(&client, &sig_url).await?;
    let expected =
        update_verify::trusted_digest_for(&public_key, &checksums, &signature, &safe_name)
            .map_err(unverified_update)?;
    // The tag check above reads the URL, which the signature does not cover. Decide the
    // downgrade question again from the signed installer name, which it does.
    update_verify::check_update_version(&safe_name, tag, env!("CARGO_PKG_VERSION"))
        .map_err(unverified_update)?;

    // 3. Stream to a private `.part` file, hashing as it arrives.
    let dir = ensure_update_download_dir()
        .map_err(|e| update_error(format!("Update download failed to prepare its folder: {e}")))?;
    let dest = update_temp_path(&safe_name);
    debug_assert_eq!(dest.parent(), Some(dir.as_path()));
    let part = dest.with_file_name(format!("kai-update-{safe_name}.part"));
    // Remove leftovers first (a regular file, or a link: removing a link never follows
    // it); `create_new` below then refuses to reuse anything that appears in between.
    let _ = std::fs::remove_file(&part);
    let _ = std::fs::remove_file(&dest);
    if let Ok(mut verified) = verified_installers().lock() {
        verified.remove(&dest);
    }

    let resp = client
        .get(&url)
        .header("User-Agent", "kai-terminal-updater")
        .header("Accept", "application/octet-stream")
        .send()
        .await
        .map_err(|e| update_error(format!("Update download failed: {e}")))?;
    if !resp.status().is_success() {
        return Err(update_error(format!(
            "Update download failed (HTTP {})",
            resp.status().as_u16()
        )));
    }
    let total = resp.content_length();
    if total.is_some_and(|t| t > update_verify::MAX_INSTALLER_BYTES) {
        return Err(update_error(
            "Update download refused: the file is larger than the allowed maximum.",
        ));
    }

    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .map_err(|e| update_error(format!("Update download failed to write file: {e}")))?;
    let mut hasher = update_verify::Sha256Stream::new();
    let mut stream = resp.bytes_stream();
    let mut received: u64 = 0;
    // Throttle progress events: every 256 KB is plenty for a bar.
    let mut since_emit: u64 = 0;

    let streamed: Result<(), TerminalError> = async {
        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| update_error(format!("Update download failed: {e}")))?;
            hasher
                .update(&bytes)
                .map_err(|e| update_error(format!("Update download refused: {e}")))?;
            file.write_all(&bytes)
                .map_err(|e| update_error(format!("Update download failed to write file: {e}")))?;
            received += bytes.len() as u64;
            since_emit += bytes.len() as u64;
            if since_emit >= 256 * 1024 {
                since_emit = 0;
                let _ = app.emit(
                    "kai-update-progress",
                    UpdateProgressEvent { received, total },
                );
            }
        }
        file.flush()
            .map_err(|e| update_error(format!("Update download failed to write file: {e}")))
    }
    .await;
    drop(file);
    if let Err(e) = streamed {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    let _ = app.emit(
        "kai-update-progress",
        UpdateProgressEvent {
            received,
            total: total.or(Some(received)),
        },
    );
    if received == 0 {
        let _ = std::fs::remove_file(&part);
        return Err(update_error("Update download failed: empty file received."));
    }

    // 4. Only a file that hashes to the SIGNED value is kept and made launchable.
    finalize_verified_download(&part, &dest, &expected, &hasher.finish())?;
    // AppImage must be executable to launch directly after download.
    #[cfg(target_os = "linux")]
    if dest
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("AppImage"))
        .unwrap_or(false)
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&dest) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(&dest, perms);
        }
    }

    Ok(UpdateDownloadResult {
        path: dest.to_string_lossy().to_string(),
        filename: safe_name,
        bytes: received,
    })
}

/// Unattended install helper: a detached process that outlives Kai.
///
/// Kai cannot overwrite itself while running (Windows locks the `.exe`, a
/// macOS bundle must not be swapped under a live process), so the update is
/// applied by a short-lived helper that (1) waits for Kai to exit, (2)
/// installs, (3) deletes the downloaded installer — the only moment it is
/// guaranteed to be finished with — and (4) reopens Kai, so the new version
/// comes up with no manual close/reopen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallHelper {
    pub program: String,
    pub args: Vec<String>,
}

/// Windows: wait for Kai, check the installer against the digest Kai verified,
/// run the NSIS (`/S`) or MSI (`/qn`) installer to completion, delete it, reopen
/// Kai. Nothing is shown except Windows' own UAC consent for the per-machine MSI;
/// progress lives in Kai's UI. Arguments arrive as bound parameters (`-File`),
/// never spliced into the script text. Always reopens Kai, even after a refused,
/// cancelled or failed install, so the user is never left without a running app.
/// The outcome goes to `$Log` (see [`update_helper_log_path`]). ASCII only:
/// PowerShell 5.1 reads BOM-less files as ANSI.
///
/// The installer is held open from the hash check until the install has
/// finished, shared for reading only: the installer and `msiexec` can read it,
/// nothing can change, replace or delete it in between, so the bytes that run
/// are the bytes checked (no check-then-use race while Kai shuts down).
#[cfg(target_os = "windows")]
pub const WINDOWS_INSTALL_SCRIPT: &str = r#"param([int]$AppPid, [string]$Installer, [string]$AppExe, [string]$Mode, [string]$Sha256, [string]$Log)
$ErrorActionPreference = 'SilentlyContinue'
function Write-UpdateLog([string]$Text) {
  if ($Log) { Add-Content -LiteralPath $Log -Value ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') + ' ' + $Text) }
}
try { Wait-Process -Id $AppPid -Timeout 120 } catch {}
$hold = $null
try { $hold = [System.IO.File]::Open($Installer, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read) } catch {}
$verified = $false
if ($null -eq $hold) {
  Write-UpdateLog 'refused: the installer is missing or could not be opened'
} else {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $actual = -join ($sha.ComputeHash($hold) | ForEach-Object { $_.ToString('x2') })
  $sha.Dispose()
  if ($Sha256 -and ($actual -eq $Sha256.ToLowerInvariant())) {
    $verified = $true
  } else {
    Write-UpdateLog ('refused: the installer changed after verification (sha256 ' + $actual + ')')
  }
}
if ($verified) {
  Write-UpdateLog 'verified; installing'
  $proc = $null
  if ($Mode -eq 'msi') {
    $proc = Start-Process -FilePath 'msiexec.exe' -Verb RunAs -ArgumentList @('/i', ('"' + $Installer + '"'), '/qn', '/norestart') -Wait -PassThru
  } else {
    $proc = Start-Process -FilePath $Installer -ArgumentList '/S' -Wait -PassThru
  }
  if ($null -eq $proc) {
    Write-UpdateLog 'failed: the installer did not start (permission refused?)'
  } elseif ($proc.ExitCode -eq 0 -or $proc.ExitCode -eq 3010) {
    Write-UpdateLog ('installed (exit code ' + $proc.ExitCode + ')')
  } else {
    Write-UpdateLog ('failed: installer exit code ' + $proc.ExitCode)
  }
}
if ($null -ne $hold) { $hold.Dispose() }
for ($i = 0; $i -lt 20 -and (Test-Path -LiteralPath $Installer); $i++) {
  Remove-Item -LiteralPath $Installer -Force
  if (Test-Path -LiteralPath $Installer) { Start-Sleep -Milliseconds 500 }
}
if (Test-Path -LiteralPath $AppExe) {
  Start-Process -FilePath $AppExe -WorkingDirectory (Split-Path -Parent $AppExe)
}
Remove-Item -LiteralPath $PSCommandPath -Force
"#;

/// macOS: wait for Kai, check the `.dmg` against the digest Kai verified, mount
/// it, swap the running `.app` bundle for the new one (rolled back on failure),
/// unmount, delete the `.dmg`, reopen. The outcome goes to `$5`.
/// Positional args: `$1` Kai pid, `$2` dmg, `$3` current `.app` bundle,
/// `$4` verified SHA-256 (hex), `$5` log file.
#[cfg(target_os = "macos")]
const MACOS_INSTALL_SCRIPT: &str = r#"APP_PID="$1"; DMG="$2"; BUNDLE="$3"; SHA="$4"; LOG="$5"
log() { [ -n "$LOG" ] && printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }
i=0
while kill -0 "$APP_PID" 2>/dev/null && [ "$i" -lt 240 ]; do sleep 0.5; i=$((i+1)); done
ACTUAL="$(shasum -a 256 "$DMG" 2>/dev/null | cut -d ' ' -f 1)"
if [ -z "$SHA" ] || [ "$ACTUAL" != "$SHA" ]; then
  log "refused: the disk image changed after verification (sha256 $ACTUAL)"
  rm -f "$DMG"
  open "$BUNDLE"
  exit 1
fi
log "verified; installing"
STATUS="failed: the disk image could not be mounted"
MNT="$(mktemp -d "${TMPDIR:-/tmp}/kai-update-mnt.XXXXXX")"
if hdiutil attach -nobrowse -noautoopen -readonly -mountpoint "$MNT" "$DMG" >/dev/null 2>&1; then
  STATUS="failed: the disk image holds no app, or copying it failed"
  SRC="$(find "$MNT" -maxdepth 1 -name '*.app' -print | head -n 1)"
  if [ -n "$SRC" ] && ditto "$SRC" "$BUNDLE.kai-new"; then
    xattr -dr com.apple.quarantine "$BUNDLE.kai-new" 2>/dev/null
    STATUS="failed: the installed app could not be replaced (kept as it was)"
    if mv "$BUNDLE" "$BUNDLE.kai-old"; then
      if mv "$BUNDLE.kai-new" "$BUNDLE"; then rm -rf "$BUNDLE.kai-old"; STATUS="installed"
      else mv "$BUNDLE.kai-old" "$BUNDLE"; rm -rf "$BUNDLE.kai-new"; fi
    else rm -rf "$BUNDLE.kai-new"; fi
  else rm -rf "$BUNDLE.kai-new"; fi
  hdiutil detach "$MNT" -quiet || hdiutil detach "$MNT" -force -quiet
fi
log "$STATUS"
rmdir "$MNT" 2>/dev/null
rm -f "$DMG"
open "$BUNDLE"
"#;

/// Linux `.deb`: wait for Kai, install through polkit (`pkexec`, one GUI
/// password prompt), delete the package, reopen Kai. The outcome goes to `$5`.
/// Positional args: `$1` Kai pid, `$2` deb, `$3` Kai executable,
/// `$4` verified SHA-256 (hex), `$5` log file.
///
/// The install runs as root, so root first copies the package into a fresh
/// directory only root can write, checks the COPY against the digest Kai
/// verified and installs that copy: after the check, nothing a user process
/// can change is read by the root step (exit 3 = refused).
#[cfg(all(unix, not(target_os = "macos")))]
pub const LINUX_DEB_INSTALL_SCRIPT: &str = r#"APP_PID="$1"; PKG="$2"; APP="$3"; SHA="$4"; LOG="$5"
log() { [ -n "$LOG" ] && printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }
i=0
while kill -0 "$APP_PID" 2>/dev/null && [ "$i" -lt 240 ]; do sleep 0.5; i=$((i+1)); done
pkexec sh -c '
d="$(mktemp -d)" || exit 4
if [ -n "$2" ] && cp -- "$1" "$d/kai-update.deb" && [ "$(sha256sum "$d/kai-update.deb" | cut -d " " -f 1)" = "$2" ]; then
  DEBIAN_FRONTEND=noninteractive apt-get install -y "$d/kai-update.deb" || dpkg -i "$d/kai-update.deb"
  r=$?
else
  r=3
fi
rm -rf "$d"
exit $r' kai-update "$PKG" "$SHA"
CODE=$?
case "$CODE" in
  0) log "installed" ;;
  3) log "refused: the package changed after verification" ;;
  126|127) log "failed: administrator permission was refused or pkexec is unavailable (exit $CODE)" ;;
  *) log "failed: the package manager reported exit code $CODE" ;;
esac
rm -f "$PKG"
nohup "$APP" >/dev/null 2>&1 &
"#;

/// Linux AppImage: wait for Kai, check the new AppImage against the digest Kai
/// verified, replace the running AppImage file in place, reopen it. The
/// downloaded file is moved over the old one (nothing left to delete) and
/// removed if the check or the move fails. The outcome goes to `$5`.
/// Positional args: `$1` Kai pid, `$2` new AppImage, `$3` current AppImage,
/// `$4` verified SHA-256 (hex), `$5` log file.
#[cfg(all(unix, not(target_os = "macos")))]
pub const LINUX_APPIMAGE_INSTALL_SCRIPT: &str = r#"APP_PID="$1"; NEW="$2"; TARGET="$3"; SHA="$4"; LOG="$5"
log() { [ -n "$LOG" ] && printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >> "$LOG"; }
i=0
while kill -0 "$APP_PID" 2>/dev/null && [ "$i" -lt 240 ]; do sleep 0.5; i=$((i+1)); done
ACTUAL="$(sha256sum "$NEW" 2>/dev/null | cut -d ' ' -f 1)"
if [ -z "$SHA" ] || [ "$ACTUAL" != "$SHA" ]; then
  log "refused: the AppImage changed after verification (sha256 $ACTUAL)"
  rm -f "$NEW"
elif chmod +x "$NEW" && mv -f "$NEW" "$TARGET"; then
  log "installed"
else
  rm -f "$NEW"
  log "failed: the running AppImage could not be replaced"
fi
nohup "$TARGET" >/dev/null 2>&1 &
"#;

/// Where the install helper writes what happened (`verified; installing`,
/// `installed`, `refused: ...`, `failed: ...`), one line per step. Kai writes
/// the first line before it starts the helper; the next update replaces the
/// file. Not swept with the installers (no `kai-update-` prefix).
pub fn update_helper_log_path() -> PathBuf {
    update_download_dir().join("update-helper.log")
}

/// Starts a fresh helper log naming the installer about to run.
#[cfg_attr(not(feature = "tauri"), allow(dead_code))]
fn begin_helper_log(log: &Path, installer: &Path, sha256_hex: &str) {
    let name = installer
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let _ = std::fs::write(
        log,
        format!(
            "unix:{secs} Kai {} verified {name} (sha256 {sha256_hex}); starting the install helper\n",
            env!("CARGO_PKG_VERSION")
        ),
    );
}

/// True when a file can be created in `dir` (the swap/replace would work).
pub fn dir_is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".kai-update-write-test-{}", std::process::id()));
    match std::fs::File::create(&probe) {
        Ok(_) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// True when an executable called `name` exists in one of the `PATH` dirs.
pub fn find_in_path(name: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(name).is_file()))
        .unwrap_or(false)
}

/// The `.app` bundle containing `exe` (`/Applications/kai.app/Contents/MacOS/kai`
/// → `/Applications/kai.app`). `None` for a dev build running outside a bundle.
pub fn app_bundle_of(exe: &Path) -> Option<PathBuf> {
    exe.ancestors()
        .find(|p| p.extension().and_then(|e| e.to_str()) == Some("app"))
        .map(Path::to_path_buf)
}

/// Which installer flavour matches how this copy of Kai was installed, when
/// that differs from the OS default pick (`"appimage"`: running from an
/// AppImage, so a `.deb` would add a second system copy; `"msi"`: installed
/// under Program Files by the MSI, so the per-user NSIS `.exe` would add a
/// second copy). `None` keeps the default selection.
pub fn install_hint(
    exe: &Path,
    appimage_env: Option<&str>,
    program_dirs: &[String],
) -> Option<&'static str> {
    if appimage_env.map(|a| !a.is_empty()).unwrap_or(false) {
        return Some("appimage");
    }
    let exe_lower = exe.to_string_lossy().replace('/', "\\").to_lowercase();
    let under_program_files = program_dirs.iter().any(|dir| {
        let dir_lower = dir.replace('/', "\\").trim_end_matches('\\').to_lowercase();
        !dir_lower.is_empty() && exe_lower.starts_with(&format!("{dir_lower}\\"))
    });
    if under_program_files {
        return Some("msi");
    }
    None
}

/// Builds the helper that will install `installer` once Kai (`app_pid`) has
/// exited and reopen `current_exe`. `None` means no unattended path exists
/// here (unsupported package type, no `pkexec`, read-only install dir, dev
/// build outside a bundle…) and the caller falls back to the manual flow.
///
/// `sha256_hex` is the digest Kai verified the installer against (lowercase
/// hex): the helper checks the file against it once more immediately before it
/// installs, and refuses anything else. `log` receives the outcome.
pub fn prepare_unattended_install(
    installer: &Path,
    app_pid: u32,
    current_exe: &Path,
    sha256_hex: &str,
    log: &Path,
) -> Option<InstallHelper> {
    if sha256_hex.len() != 64
        || !sha256_hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let log_s = log.to_str()?.to_string();
    let ext = installer
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();
    let pid = app_pid.to_string();
    let installer_s = installer.to_str()?.to_string();

    #[cfg(target_os = "windows")]
    {
        let exe_s = current_exe.to_str()?.to_string();
        let mode = match ext.as_str() {
            "msi" => "msi",
            "exe" => "exe",
            _ => return None,
        };
        let script = ensure_update_download_dir()
            .ok()?
            .join(format!("{UPDATE_TEMP_PREFIX}run-{app_pid}.ps1"));
        std::fs::write(&script, WINDOWS_INSTALL_SCRIPT).ok()?;
        return Some(InstallHelper {
            program: "powershell.exe".to_string(),
            args: [
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-WindowStyle",
                "Hidden",
                "-File",
                script.to_str()?,
                "-AppPid",
                pid.as_str(),
                "-Installer",
                installer_s.as_str(),
                "-AppExe",
                exe_s.as_str(),
                "-Mode",
                mode,
                "-Sha256",
                sha256_hex,
                "-Log",
                log_s.as_str(),
            ]
            .iter()
            .map(|s| s.to_string())
            .collect(),
        });
    }

    #[cfg(target_os = "macos")]
    {
        if ext != "dmg" {
            return None;
        }
        let bundle = app_bundle_of(current_exe)?;
        if !dir_is_writable(bundle.parent()?) {
            return None;
        }
        return Some(InstallHelper {
            program: "/bin/sh".to_string(),
            args: vec![
                "-c".to_string(),
                MACOS_INSTALL_SCRIPT.to_string(),
                "kai-update".to_string(),
                pid,
                installer_s,
                bundle.to_str()?.to_string(),
                sha256_hex.to_string(),
                log_s,
            ],
        });
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let exe_s = current_exe.to_str()?.to_string();
        let (script, target) = match ext.as_str() {
            "deb" => {
                if !find_in_path("pkexec") || !(find_in_path("apt-get") || find_in_path("dpkg")) {
                    return None;
                }
                (LINUX_DEB_INSTALL_SCRIPT, exe_s)
            }
            "appimage" => {
                let current =
                    PathBuf::from(std::env::var_os("APPIMAGE").filter(|a| !a.is_empty())?);
                if !current.is_file() || !dir_is_writable(current.parent()?) {
                    return None;
                }
                (LINUX_APPIMAGE_INSTALL_SCRIPT, current.to_str()?.to_string())
            }
            _ => return None,
        };
        return Some(InstallHelper {
            program: "sh".to_string(),
            args: vec![
                "-c".to_string(),
                script.to_string(),
                "kai-update".to_string(),
                pid,
                installer_s,
                target,
                sha256_hex.to_string(),
                log_s,
            ],
        });
    }

    #[allow(unreachable_code)]
    None
}

/// Starts the helper fully detached (own process group / no console window)
/// so it keeps running after Kai exits.
pub fn spawn_install_helper(helper: &InstallHelper) -> std::io::Result<()> {
    use std::process::{Command, Stdio};

    let mut cmd = Command::new(&helper.program);
    cmd.args(&helper.args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        cmd.creation_flags(0x08000000 | 0x00000200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    cmd.spawn().map(|_| ())
}

/// Quits Kai shortly after the command returns, so the "installing" message
/// can paint and the helper (waiting on this pid) can take over.
#[cfg(feature = "tauri")]
fn schedule_app_exit(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(2000));
        crate::shutdown_app(&app);
    });
}

/// Reports how this copy of Kai was installed so the frontend can pick the
/// matching installer (see [`install_hint`]).
#[cfg(feature = "tauri")]
#[tauri::command]
pub fn get_update_install_hint_cmd() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let appimage = std::env::var("APPIMAGE").ok();
    let program_dirs: Vec<String> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .collect();
    install_hint(&exe, appimage.as_deref(), &program_dirs).map(str::to_string)
}

/// CPU architecture of the running Kai build (`x86_64`, `aarch64`, ...).
///
/// The frontend picks the installer from this, not from the WebView user
/// agent: WKWebView on Apple Silicon reports an Intel Mac and WebView2 on
/// Windows ARM64 reports x64, which would install the wrong build now that
/// releases carry both.
#[cfg(feature = "tauri")]
#[tauri::command]
pub fn get_update_arch_cmd() -> String {
    std::env::consts::ARCH.to_string()
}

/// Installs a previously downloaded installer and returns a short
/// human-readable status for the UI.
///
/// Preferred path: a detached helper installs after Kai exits, deletes the
/// installer once finished and reopens the new version (see
/// [`InstallHelper`]); Kai quits itself a moment after this returns. When no
/// unattended path exists, the installer is opened for the user instead
/// (UAC / Gatekeeper / polkit prompts still apply) and Kai keeps running
/// where the OS allows it; those leftovers are swept on the next start.
///
/// Running-work protection (REL2-02): when the launch ends Kai (see
/// [`update_launch_quits_app`]), every terminal session in every window ends
/// with it. The launch is then refused with [`TerminalError::WorkAtRisk`],
/// before anything is started, unless `acknowledged` (the sessions the user
/// agreed to end) covers all the work at risk right now; the page asks and
/// tries again. Only one launch runs at a time, and none once Kai is closing.
/// None of this replaces or weakens the installer verification above.
#[cfg(feature = "tauri")]
#[tauri::command]
pub fn launch_update_installer_cmd(
    app: AppHandle,
    pty: tauri::State<'_, crate::pty::PtyManager>,
    lifecycle: tauri::State<'_, crate::running_work::Lifecycle>,
    path: String,
    acknowledged: Option<Vec<String>>,
) -> Result<UpdateLaunchResult, TerminalError> {
    if lifecycle.shutdown.is_claimed() {
        return Err(TerminalError::IoError(
            "Kai is closing, so the update was not started.".to_string(),
        ));
    }
    let Some(launch) = lifecycle.update.try_begin() else {
        return Err(TerminalError::IoError(
            "An update is already being installed.".to_string(),
        ));
    };
    let p = Path::new(&path);
    if !is_update_download_path(p) || !p.is_file() {
        return Err(TerminalError::IoError(
            "Update installer not found. Please download it again.".to_string(),
        ));
    }
    // Never run an installer this session did not download and verify.
    let digest = ensure_installer_verified(p)?;
    let digest_hex = update_verify::digest_hex(&digest);
    let helper_log = update_helper_log_path();

    let current_exe = std::env::current_exe()
        .map_err(|e| TerminalError::IoError(format!("Failed to locate the running app: {e}")))?;
    let helper = prepare_unattended_install(
        p,
        std::process::id(),
        &current_exe,
        &digest_hex,
        &helper_log,
    );
    if update_launch_quits_app(helper.is_some(), cfg!(windows)) {
        let report = pty.work_report(None);
        if let crate::running_work::Verdict::Confirm(report) =
            crate::running_work::decide(report, acknowledged.as_deref())
        {
            // Nothing was started; dropping `launch` lets the confirmed retry through.
            return Err(TerminalError::WorkAtRisk(report));
        }
    }
    if let Some(helper) = helper {
        begin_helper_log(&helper_log, p, &digest_hex);
        spawn_install_helper(&helper)
            .map_err(|e| TerminalError::IoError(format!("Failed to start the installer: {e}")))?;
        launch.keep();
        schedule_app_exit(app);
        return Ok(UpdateLaunchResult {
            message: "Installing the update in the background. Kai will restart by itself."
                .to_string(),
            unattended: true,
        });
    }
    open_installer_manually(app, p, launch)
}

/// Whether launching an update ends Kai, and with it every terminal session:
/// the unattended helper always does (it waits for Kai to exit), and so does
/// the manual fallback on Windows, where an installer cannot replace a running
/// Kai. Elsewhere the manual fallback only opens the installer and Kai keeps
/// running.
pub fn update_launch_quits_app(unattended: bool, windows: bool) -> bool {
    unattended || windows
}

/// Fallback when no unattended install is possible: hand the installer to the
/// OS and tell the user the remaining step. `launch` is held for good when
/// this quits Kai (Windows), and released otherwise.
#[cfg(feature = "tauri")]
#[allow(unused_variables)]
fn open_installer_manually(
    app: AppHandle,
    p: &Path,
    launch: crate::running_work::ExclusiveGuard<'_>,
) -> Result<UpdateLaunchResult, TerminalError> {
    let path = p.to_string_lossy().to_string();
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_lowercase();

    #[cfg(target_os = "windows")]
    {
        if ext == "msi" {
            std::process::Command::new("msiexec")
                .args(["/i", &path])
                .spawn()
                .map_err(|e| TerminalError::IoError(format!("Failed to launch installer: {e}")))?;
        } else {
            std::process::Command::new(&path)
                .spawn()
                .map_err(|e| TerminalError::IoError(format!("Failed to launch installer: {e}")))?;
        }
        // The interactive installer cannot overwrite a running Kai.
        launch.keep();
        schedule_app_exit(app);
        return Ok(UpdateLaunchResult {
            message:
                "Windows installer launched. Complete setup to finish the update, then reopen Kai."
                    .to_string(),
            unattended: false,
        });
    }

    #[cfg(target_os = "macos")]
    {
        // Not installed from a writable bundle: mount the .dmg so the user
        // can drag Kai to /Applications.
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| TerminalError::IoError(format!("Failed to open disk image: {e}")))?;
        return Ok(UpdateLaunchResult {
            message: "Disk image opened. Drag Kai to Applications to finish the update."
                .to_string(),
            unattended: false,
        });
    }

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        // No pkexec / not an AppImage run: reveal via the default handler.
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| {
                TerminalError::IoError(format!(
                    "Failed to open update file (is xdg-open installed?): {e}"
                ))
            })?;
        return Ok(UpdateLaunchResult {
            message: if ext == "deb" {
                "Installer opened. Complete setup to finish the update.".to_string()
            } else {
                "Update file opened. Run it to finish the update.".to_string()
            },
            unattended: false,
        });
    }

    #[allow(unreachable_code)]
    Err(TerminalError::IoError(
        "Unsupported installer type on this platform.".to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_untrusted_update_hosts() {
        let _env = crate::test_support::lock_test_env();
        assert!(validate_update_asset_url("https://github.com/surajthaqurie/kai-terminal/releases/download/v0.1.5/kai_0.1.5_x64-setup.exe").is_ok());
        assert!(
            validate_update_asset_url("https://objects.githubusercontent.com/abc/file.exe").is_ok()
        );
        assert!(validate_update_asset_url("https://example.com/evil.exe").is_err());
        assert!(validate_update_asset_url(
            "http://github.com/surajthaqurie/kai-terminal/releases/download/v0.1.5/x.exe"
        )
        .is_err());
        // github.com outside our releases path must not pass.
        assert!(validate_update_asset_url(
            "https://github.com/other/repo/releases/download/v1/x.exe"
        )
        .is_err());
        // Host casing must not dodge the repo-prefix guard: `GitHub.com` is the
        // same host to the HTTP client.
        for host in ["GitHub.com", "GITHUB.COM", "github.COM"] {
            let url = format!("https://{host}/other/repo/releases/download/v1/x.exe");
            assert!(
                validate_update_asset_url(&url).is_err(),
                "should refuse {url}"
            );
        }
    }

    #[test]
    fn rejects_unsafe_filenames() {
        let _env = crate::test_support::lock_test_env();
        assert!(sanitize_update_filename("kai_0.1.5_x64-setup.exe").is_ok());
        assert!(sanitize_update_filename("kai_0.1.5_amd64.AppImage").is_ok());
        assert!(sanitize_update_filename("../evil.exe").is_err());
        assert!(sanitize_update_filename("a/b.exe").is_err());
        assert!(sanitize_update_filename("payload.sh").is_err());
        assert!(sanitize_update_filename("").is_err());
    }

    // Not tauri-gated on purpose: the release configs run `cargo test
    // --no-default-features`, which would compile this out and let exactly
    // the double-prefix regression below through CI unseen.
    #[test]
    fn download_path_check_matches_download_location() {
        let _env = crate::test_support::lock_test_env();
        // Exactly what the download command returns (temp_dir may end in a
        // separator on Windows) must be accepted.
        let dest = update_temp_path("kai_0.1.5_x64-setup.exe");
        assert!(is_update_download_path(&dest));
        // Every installer flavour the three OSes produce is on this path.
        for name in [
            "kai_0.1.5_amd64.deb",
            "kai_0.1.5_aarch64.dmg",
            "kai_0.1.5_amd64.AppImage",
        ] {
            assert!(
                is_update_download_path(&update_temp_path(name)),
                "path check rejected {name}"
            );
        }
        // The prefix must be handled exactly once: a file literally named
        // `kai-update-kai-update-<asset>` (what a double-append would expect)
        // is not a download location.
        assert!(!is_update_download_path(
            &std::env::temp_dir().join("kai-update-kai-update-kai_0.1.5_x64-setup.exe")
        ));
        // Other files in temp, other dirs and non-prefixed names are refused.
        assert!(!is_update_download_path(
            &std::env::temp_dir().join("kai_0.1.5_x64-setup.exe")
        ));
        assert!(!is_update_download_path(
            &std::env::temp_dir()
                .join("sub")
                .join("kai-update-kai_0.1.5_x64-setup.exe")
        ));
        assert!(!is_update_download_path(Path::new("kai-update-x.exe")));
    }

    #[test]
    fn finds_the_app_bundle_of_a_macos_executable() {
        let _env = crate::test_support::lock_test_env();
        assert_eq!(
            app_bundle_of(Path::new("/Applications/kai.app/Contents/MacOS/kai")),
            Some(PathBuf::from("/Applications/kai.app"))
        );
        // Dev build outside a bundle: no unattended swap.
        assert_eq!(app_bundle_of(Path::new("/work/target/debug/kai")), None);
    }

    #[test]
    fn install_hint_follows_how_kai_was_installed() {
        let _env = crate::test_support::lock_test_env();
        let pf = vec![r"C:\Program Files".to_string()];
        let msi = Path::new(r"C:\Program Files\kai\kai.exe");
        let nsis = Path::new(r"C:\Users\me\AppData\Local\kai\kai.exe");
        assert_eq!(install_hint(msi, None, &pf), Some("msi"));
        assert_eq!(
            install_hint(Path::new(r"c:\program files\kai\kai.exe"), None, &pf),
            Some("msi")
        );
        assert_eq!(install_hint(nsis, None, &pf), None);
        // Sibling dir with the same prefix must not match.
        assert_eq!(
            install_hint(Path::new(r"C:\Program Files Extra\kai.exe"), None, &pf),
            None
        );
        assert_eq!(
            install_hint(
                Path::new("/tmp/.mount_kai/usr/bin/kai"),
                Some("/x/kai.AppImage"),
                &[]
            ),
            Some("appimage")
        );
        assert_eq!(install_hint(nsis, Some(""), &[]), None);
    }

    #[test]
    fn dir_is_writable_probes_and_cleans_up() {
        let _env = crate::test_support::lock_test_env();
        let dir = std::env::temp_dir();
        assert!(dir_is_writable(&dir));
        assert!(!dir_is_writable(
            &dir.join("kai-no-such-dir-for-update-test")
        ));
    }

    #[test]
    fn an_update_that_quits_kai_is_the_one_that_needs_running_work_protected() {
        // The unattended helper waits for Kai to exit, on every OS.
        assert!(update_launch_quits_app(true, false));
        assert!(update_launch_quits_app(true, true));
        // The manual fallback quits Kai on Windows only (the installer cannot replace it).
        assert!(update_launch_quits_app(false, true));
        // macOS/Linux manual fallback: Kai keeps running, nothing to protect.
        assert!(!update_launch_quits_app(false, false));
    }

    #[test]
    fn unattended_install_refuses_unsupported_files() {
        let _env = crate::test_support::lock_test_env();
        let exe = std::env::current_exe().unwrap();
        // Not an installer type on any OS: always falls back to manual.
        let log = std::env::temp_dir().join("kai-update-test-helper.log");
        let digest = "0".repeat(64);
        assert_eq!(
            prepare_unattended_install(Path::new("payload.sh"), 1, &exe, &digest, &log),
            None
        );
    }

    #[test]
    fn stale_sweep_removes_only_our_downloads() {
        let _env = crate::test_support::lock_test_env();
        let dir = ensure_update_download_dir().unwrap();
        // Unique names so parallel runs / real leftovers never collide.
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let ours = dir.join(format!("kai-update-sweep-test-{stamp}.exe"));
        let foreign = dir.join(format!("kai-sweep-foreign-{stamp}.exe"));
        std::fs::write(&ours, b"stale installer").unwrap();
        std::fs::write(&foreign, b"not ours").unwrap();
        // max_age 0: everything qualifies by age; the prefix decides.
        let removed = cleanup_stale_update_downloads(0);
        assert!(removed >= 1);
        assert!(!ours.exists());
        assert!(foreign.exists());
        let _ = std::fs::remove_file(&foreign);
    }

    #[test]
    fn stale_sweep_keeps_fresh_downloads() {
        let _env = crate::test_support::lock_test_env();
        let dir = ensure_update_download_dir().unwrap();
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let fresh = dir.join(format!("kai-update-fresh-test-{stamp}.exe"));
        std::fs::write(&fresh, b"installer still running").unwrap();
        // A huge max age keeps a just-written file.
        assert_eq!(cleanup_stale_update_downloads(u64::MAX), 0);
        assert!(fresh.exists());
        let _ = std::fs::remove_file(&fresh);
    }

    /// A fresh, empty folder for one helper test.
    fn helper_test_dir(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("kai-helper-test-{tag}-{stamp}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// SHA-256 by the OS's own tool (an independent implementation; these tests also
    /// run without the `tauri` feature, where `update_verify` is compiled out).
    fn sha256_hex_of_file(path: &Path) -> String {
        #[cfg(windows)]
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!(
                "(Get-FileHash -Algorithm SHA256 -LiteralPath '{}').Hash.ToLowerInvariant()",
                path.display().to_string().replace('\'', "''")
            ))
            .output()
            .unwrap();
        #[cfg(unix)]
        let out = std::process::Command::new("sha256sum")
            .arg(path)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let hex = text.split_whitespace().next().unwrap_or("").to_string();
        assert_eq!(hex.len(), 64, "no digest for {}: {text}", path.display());
        hex
    }

    /// The pid of a process that has already exited: the helper's wait returns at once.
    fn exited_pid() -> u32 {
        #[cfg(windows)]
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "exit 0"])
            .spawn()
            .unwrap();
        #[cfg(unix)]
        let mut child = std::process::Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        pid
    }

    #[test]
    fn the_helper_is_only_built_with_a_well_formed_verified_digest() {
        let _env = crate::test_support::lock_test_env();
        let exe = std::env::current_exe().unwrap();
        let log = std::env::temp_dir().join("kai-update-test-helper.log");
        let installer = Path::new("kai_9.9.9_x64-setup.exe");
        for bad in ["", "abc", &"g".repeat(64), &"A".repeat(64), &"0".repeat(63)] {
            assert_eq!(
                prepare_unattended_install(installer, 1, &exe, bad, &log),
                None,
                "digest {bad:?} must not produce a helper"
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_windows_helper_hands_the_digest_and_log_to_the_script() {
        let _env = crate::test_support::lock_test_env();
        let exe = std::env::current_exe().unwrap();
        let dir = helper_test_dir("args");
        let log = dir.join("update-helper.log");
        let digest = "ab".repeat(32);
        let helper = prepare_unattended_install(
            &dir.join("kai_9.9.9_x64-setup.exe"),
            1,
            &exe,
            &digest,
            &log,
        )
        .expect("an .exe installer has an unattended path on Windows");
        let at = |flag: &str| helper.args.iter().position(|a| a == flag).unwrap();
        assert_eq!(helper.args[at("-Sha256") + 1], digest);
        assert_eq!(helper.args[at("-Log") + 1], log.to_str().unwrap());
        // The script was written next to the downloads; remove it.
        let _ = std::fs::remove_file(&helper.args[at("-File") + 1]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Runs the real Windows install helper on a stand-in installer: a copy of
    /// `hostname.exe`, which refuses `/S` with exit code 1 and changes nothing.
    #[cfg(target_os = "windows")]
    fn run_windows_helper(dir: &Path, installer: &Path, sha256: &str) -> String {
        let script = dir.join("helper.ps1");
        let log = dir.join("update-helper.log");
        std::fs::write(&script, WINDOWS_INSTALL_SCRIPT).unwrap();
        let status = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(&script)
            .args(["-AppPid", &exited_pid().to_string(), "-Installer"])
            .arg(installer)
            .arg("-AppExe")
            .arg(dir.join("no-such-kai.exe")) // nothing is reopened
            .args(["-Mode", "exe", "-Sha256", sha256, "-Log"])
            .arg(&log)
            .status()
            .unwrap();
        assert!(status.success());
        std::fs::read_to_string(&log).unwrap_or_default()
    }

    #[cfg(target_os = "windows")]
    fn stand_in_installer(dir: &Path) -> PathBuf {
        let installer = dir.join("kai-update-kai_9.9.9_x64-setup.exe");
        let system = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        std::fs::copy(system.join("System32").join("hostname.exe"), &installer).unwrap();
        installer
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_windows_helper_runs_an_installer_that_still_matches_and_logs_its_exit_code() {
        let _env = crate::test_support::lock_test_env();
        let dir = helper_test_dir("win-ok");
        let installer = stand_in_installer(&dir);
        let digest = sha256_hex_of_file(&installer);

        let log = run_windows_helper(&dir, &installer, &digest);

        assert!(log.contains("verified; installing"), "{log}");
        // The stand-in ran (hostname.exe rejects /S): a failed install is reported, not hidden.
        assert!(log.contains("failed: installer exit code 1"), "{log}");
        assert!(!installer.exists(), "the installer is deleted afterwards");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_windows_helper_refuses_an_installer_changed_after_verification() {
        let _env = crate::test_support::lock_test_env();
        let dir = helper_test_dir("win-swap");
        let installer = stand_in_installer(&dir);
        let digest = sha256_hex_of_file(&installer);
        // Swapped while Kai was shutting down (between the launch gate and the helper).
        std::fs::write(&installer, b"something else").unwrap();

        let log = run_windows_helper(&dir, &installer, &digest);

        assert!(
            log.contains("refused: the installer changed after verification"),
            "{log}"
        );
        assert!(!log.contains("installing"), "nothing ran: {log}");
        assert!(!log.contains("exit code"), "nothing ran: {log}");
        assert!(!installer.exists(), "the changed file is deleted");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn the_windows_helper_refuses_a_missing_installer() {
        let _env = crate::test_support::lock_test_env();
        let dir = helper_test_dir("win-missing");
        let log = run_windows_helper(&dir, &dir.join("gone.exe"), &"0".repeat(64));
        assert!(log.contains("refused: the installer is missing"), "{log}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Fake `pkexec` (runs its command as this user), `apt-get` and `dpkg` (record
    /// the file they were given and its hash): the real deb helper, no root.
    #[cfg(target_os = "linux")]
    fn run_deb_helper(dir: &Path, pkg: &Path, sha256: &str, apt_exit: i32) -> (String, String) {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let record = dir.join("apt-record");
        let tools = [
            ("pkexec", "#!/bin/sh\nexec \"$@\"\n".to_string()),
            (
                "apt-get",
                format!(
                    "#!/bin/sh\nfor a; do f=\"$a\"; done\nprintf '%s %s\\n' \"$f\" \"$(sha256sum \"$f\" | cut -d ' ' -f 1)\" >> '{}'\nexit {apt_exit}\n",
                    record.display()
                ),
            ),
            ("dpkg", "#!/bin/sh\nexit 1\n".to_string()),
        ];
        for (name, body) in tools {
            let path = bin.join(name);
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let log = dir.join("update-helper.log");
        let path = format!(
            "{}:{}",
            bin.display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let status = std::process::Command::new("sh")
            .args(["-c", LINUX_DEB_INSTALL_SCRIPT, "kai-update"])
            .arg(exited_pid().to_string())
            .arg(pkg)
            .arg("/bin/true")
            .arg(sha256)
            .arg(&log)
            .env("PATH", path)
            .status()
            .unwrap();
        assert!(status.success());
        (
            std::fs::read_to_string(&log).unwrap_or_default(),
            std::fs::read_to_string(&record).unwrap_or_default(),
        )
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_deb_helper_installs_a_checked_copy_the_user_cannot_change() {
        let _env = crate::test_support::lock_test_env();
        let dir = helper_test_dir("deb-ok");
        let pkg = dir.join("kai-update-kai_9.9.9_amd64.deb");
        std::fs::write(&pkg, b"genuine package").unwrap();
        let digest = sha256_hex_of_file(&pkg);

        let (log, record) = run_deb_helper(&dir, &pkg, &digest, 0);

        assert!(log.contains("installed"), "{log}");
        let (installed, hash) = record.trim().split_once(' ').expect("apt-get ran");
        assert_ne!(
            Path::new(installed),
            pkg.as_path(),
            "the package manager gets the private copy, not the user's file"
        );
        assert!(installed.ends_with("/kai-update.deb"), "{installed}");
        assert_eq!(hash, digest, "the installed bytes are the verified bytes");
        assert!(!pkg.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_deb_helper_refuses_a_package_changed_after_verification() {
        let _env = crate::test_support::lock_test_env();
        let dir = helper_test_dir("deb-swap");
        let pkg = dir.join("kai-update-kai_9.9.9_amd64.deb");
        std::fs::write(&pkg, b"genuine package").unwrap();
        let digest = sha256_hex_of_file(&pkg);
        std::fs::write(&pkg, b"swapped package").unwrap();

        let (log, record) = run_deb_helper(&dir, &pkg, &digest, 0);

        assert!(log.contains("refused: the package changed"), "{log}");
        assert!(record.is_empty(), "the package manager never ran: {record}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_deb_helper_reports_a_failed_install() {
        let _env = crate::test_support::lock_test_env();
        let dir = helper_test_dir("deb-fail");
        let pkg = dir.join("kai-update-kai_9.9.9_amd64.deb");
        std::fs::write(&pkg, b"genuine package").unwrap();
        let digest = sha256_hex_of_file(&pkg);

        let (log, _) = run_deb_helper(&dir, &pkg, &digest, 100);

        // apt-get failed, then the dpkg fallback failed (exit 1).
        assert!(
            log.contains("failed: the package manager reported exit code 1"),
            "{log}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_appimage_helper_replaces_only_with_the_verified_file() {
        let _env = crate::test_support::lock_test_env();
        for (tag, tamper) in [("appimage-ok", false), ("appimage-swap", true)] {
            let dir = helper_test_dir(tag);
            let target = dir.join("kai.AppImage");
            let new = dir.join("kai-update-kai_9.9.9_amd64.AppImage");
            std::fs::write(&target, b"old version").unwrap();
            std::fs::write(&new, b"#!/bin/sh\nexit 0\n").unwrap();
            let digest = sha256_hex_of_file(&new);
            if tamper {
                std::fs::write(&new, b"#!/bin/sh\necho swapped\n").unwrap();
            }
            let log = dir.join("update-helper.log");
            let status = std::process::Command::new("sh")
                .args(["-c", LINUX_APPIMAGE_INSTALL_SCRIPT, "kai-update"])
                .arg(exited_pid().to_string())
                .arg(&new)
                .arg(&target)
                .arg(&digest)
                .arg(&log)
                .status()
                .unwrap();
            assert!(status.success());
            let log = std::fs::read_to_string(&log).unwrap_or_default();
            let now = std::fs::read(&target).unwrap();
            if tamper {
                assert!(log.contains("refused"), "{log}");
                assert_eq!(now, b"old version", "the running AppImage is kept");
            } else {
                assert!(log.contains("installed"), "{log}");
                assert_eq!(now, b"#!/bin/sh\nexit 0\n");
            }
            assert!(!new.exists());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
