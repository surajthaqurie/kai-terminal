//! Integrity and authenticity checks for downloaded updates (SEC-02).
//!
//! Releases publish two extra assets next to the installers:
//!
//! * `SHA256SUMS`: `sha256sum` output, one `<hex>  <file name>` line per installer;
//! * `SHA256SUMS.sig`: a raw 64-byte Ed25519 signature over those exact bytes.
//!
//! The matching public key is compiled into the app (`update-public-key.hex`), so
//! an installer is trusted only if (1) the checksums file verifies against the
//! embedded key and (2) the downloaded bytes hash to the value signed for that
//! file name. TLS and the GitHub account are therefore no longer the only thing
//! standing between a stolen release token and a silent installer on every
//! user's machine. Nothing here touches the network or the filesystem layout;
//! `updater.rs` drives the download and refuses to launch anything this module
//! has not verified.

use ring::{digest, signature};
use std::cmp::Ordering;
use std::collections::HashMap;
use std::fmt;
use std::io::Read;
use std::path::Path;

/// Public half of the release signing key (32 raw bytes, lowercase hex).
const UPDATE_PUBLIC_KEY_HEX: &str = include_str!("../update-public-key.hex");

/// Most bytes accepted for `SHA256SUMS` / `SHA256SUMS.sig`: both are tiny.
pub const MAX_CHECKSUMS_BYTES: usize = 1024 * 1024;
/// Most bytes accepted for one installer. The largest shipped installer is well
/// under 250 MB; this only stops an endless stream from filling the disk.
pub const MAX_INSTALLER_BYTES: u64 = 1024 * 1024 * 1024;
/// Length of an Ed25519 signature.
const SIGNATURE_LEN: usize = 64;

#[derive(Debug, PartialEq, Eq)]
pub enum UpdateVerifyError {
    /// No usable public key is compiled in (a build misconfiguration).
    NoPublicKey,
    /// The checksums file is not signed by the release key (or the signature is malformed).
    BadSignature,
    /// The signed checksums do not list this installer.
    NotListed(String),
    /// The downloaded bytes do not hash to the signed value.
    HashMismatch { expected: String, actual: String },
    /// The installer is larger than [`MAX_INSTALLER_BYTES`].
    TooLarge,
    /// Reading the downloaded file failed.
    Io(String),
    /// The signed installer name carries no release version (`kai_<version>_...`).
    NoSignedVersion(String),
    /// The release tag in the download URL names another version than the signed
    /// installer name: a release re-published under a different tag.
    VersionMismatch { signed: String, tag: String },
    /// The signed version is not newer than the running app (a downgrade or a replay).
    NotNewer { signed: String, current: String },
    /// The signed version is a pre-release (`1.0.0-rc.1`) and the running app is a
    /// stable release: stable installs are offered stable releases only.
    PrereleaseNotOffered { signed: String, current: String },
}

impl fmt::Display for UpdateVerifyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoPublicKey => write!(f, "this build has no update signing key"),
            Self::BadSignature => write!(
                f,
                "the release checksums are not signed by the Kai release key"
            ),
            Self::NotListed(name) => write!(f, "the signed checksums do not list {name}"),
            Self::HashMismatch { expected, actual } => write!(
                f,
                "the downloaded file does not match its signed checksum (expected {expected}, got {actual})"
            ),
            Self::TooLarge => write!(f, "the update file is larger than the allowed maximum"),
            Self::Io(e) => write!(f, "could not read the downloaded file: {e}"),
            Self::NoSignedVersion(name) => {
                write!(f, "the signed installer name {name} carries no version")
            }
            Self::VersionMismatch { signed, tag } => write!(
                f,
                "release {tag} holds a signed installer for version {signed}"
            ),
            Self::NotNewer { signed, current } => write!(
                f,
                "version {signed} is not newer than the running version ({current})"
            ),
            Self::PrereleaseNotOffered { signed, current } => write!(
                f,
                "version {signed} is a pre-release; the running version ({current}) takes stable releases only"
            ),
        }
    }
}

/// The embedded release public key, or `None` if the key file is not 32 hex bytes.
pub fn embedded_public_key() -> Option<[u8; 32]> {
    decode_hex_32(UPDATE_PUBLIC_KEY_HEX.trim())
}

fn decode_hex_32(hex: &str) -> Option<[u8; 32]> {
    if hex.len() != 64 || !hex.is_ascii() {
        return None;
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok()?;
    }
    Some(out)
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Verifies `signature` (raw 64 bytes) over `message` against `public_key`.
pub fn verify_signature(
    public_key: &[u8; 32],
    message: &[u8],
    signature: &[u8],
) -> Result<(), UpdateVerifyError> {
    if signature.len() != SIGNATURE_LEN {
        return Err(UpdateVerifyError::BadSignature);
    }
    signature::UnparsedPublicKey::new(&signature::ED25519, public_key)
        .verify(message, signature)
        .map_err(|_| UpdateVerifyError::BadSignature)
}

/// Parses `sha256sum` output into `file name -> digest`. Lines that are not a
/// 64-hex digest followed by a file name are ignored; `*name` (binary mode) is
/// accepted. A name that appears twice with different digests is dropped
/// entirely so an ambiguous file can never verify.
pub fn parse_checksums(text: &str) -> HashMap<String, [u8; 32]> {
    let mut out: HashMap<String, [u8; 32]> = HashMap::new();
    let mut conflicted: Vec<String> = Vec::new();
    for line in text.lines() {
        let line = line.trim_end_matches('\r');
        let Some((hex, rest)) = line.split_once(' ') else {
            continue;
        };
        let Some(digest) = decode_hex_32(&hex.to_ascii_lowercase()) else {
            continue;
        };
        let name = rest.trim_start_matches([' ', '*']).trim();
        if name.is_empty() || name.contains('/') || name.contains('\\') {
            continue;
        }
        match out.get(name) {
            Some(existing) if *existing != digest => conflicted.push(name.to_string()),
            _ => {
                out.insert(name.to_string(), digest);
            }
        }
    }
    for name in conflicted {
        out.remove(&name);
    }
    out
}

/// Verifies the signed checksums document and returns the digest it lists for
/// `asset_name`. Fails closed: an unsigned, tampered or foreign document, or an
/// asset the document does not list, never yields a digest.
pub fn trusted_digest_for(
    public_key: &[u8; 32],
    checksums: &[u8],
    signature: &[u8],
    asset_name: &str,
) -> Result<[u8; 32], UpdateVerifyError> {
    verify_signature(public_key, checksums, signature)?;
    let text = String::from_utf8_lossy(checksums);
    parse_checksums(&text)
        .get(asset_name)
        .copied()
        .ok_or_else(|| UpdateVerifyError::NotListed(asset_name.to_string()))
}

/// Streaming SHA-256 so a large installer is hashed while it downloads.
pub struct Sha256Stream {
    context: digest::Context,
    bytes: u64,
}

impl Default for Sha256Stream {
    fn default() -> Self {
        Self::new()
    }
}

impl Sha256Stream {
    pub fn new() -> Self {
        Self {
            context: digest::Context::new(&digest::SHA256),
            bytes: 0,
        }
    }

    /// Feeds more bytes; errors once more than [`MAX_INSTALLER_BYTES`] arrived.
    pub fn update(&mut self, chunk: &[u8]) -> Result<(), UpdateVerifyError> {
        self.bytes = self.bytes.saturating_add(chunk.len() as u64);
        if self.bytes > MAX_INSTALLER_BYTES {
            return Err(UpdateVerifyError::TooLarge);
        }
        self.context.update(chunk);
        Ok(())
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    pub fn finish(self) -> [u8; 32] {
        let mut out = [0u8; 32];
        out.copy_from_slice(self.context.finish().as_ref());
        out
    }
}

/// Compares a computed digest with the signed one.
pub fn check_digest(expected: &[u8; 32], actual: &[u8; 32]) -> Result<(), UpdateVerifyError> {
    if expected == actual {
        Ok(())
    } else {
        Err(UpdateVerifyError::HashMismatch {
            expected: to_hex(expected),
            actual: to_hex(actual),
        })
    }
}

/// SHA-256 of a file on disk (re-checked right before an installer is launched).
pub fn sha256_file(path: &Path) -> Result<[u8; 32], UpdateVerifyError> {
    let mut file = std::fs::File::open(path).map_err(|e| UpdateVerifyError::Io(e.to_string()))?;
    let mut stream = Sha256Stream::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| UpdateVerifyError::Io(e.to_string()))?;
        if n == 0 {
            break;
        }
        stream.update(&buf[..n])?;
    }
    Ok(stream.finish())
}

/// One dot-separated pre-release identifier (semver 2.0.0, section 9).
#[derive(Debug, Clone, PartialEq, Eq)]
enum PreId {
    Numeric(u64),
    Alpha(String),
}

impl Ord for PreId {
    /// Numeric identifiers compare numerically and sort before alphanumeric ones;
    /// alphanumeric ones compare in ASCII order (semver 2.0.0, section 11.4).
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (Self::Numeric(a), Self::Numeric(b)) => a.cmp(b),
            (Self::Numeric(_), Self::Alpha(_)) => Ordering::Less,
            (Self::Alpha(_), Self::Numeric(_)) => Ordering::Greater,
            (Self::Alpha(a), Self::Alpha(b)) => a.as_bytes().cmp(b.as_bytes()),
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// A parsed semantic version: `MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]`. Build
/// metadata is accepted and ignored for precedence, as semver requires.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    core: [u64; 3],
    pre: Vec<PreId>,
}

impl SemVer {
    /// Parses a version or release tag (`v1.2.3`, `1.2.3-rc.1`, `1.2.3+build.5`).
    /// Anything else, including fewer or more than three core numbers, is `None`.
    fn parse(version: &str) -> Option<Self> {
        let trimmed = version.trim().trim_start_matches(['v', 'V']);
        let without_build = match trimmed.split_once('+') {
            Some((v, build)) => {
                if build.is_empty()
                    || !build
                        .split('.')
                        .all(|p| !p.is_empty() && p.bytes().all(is_identifier_byte))
                {
                    return None;
                }
                v
            }
            None => trimmed,
        };
        let (core_text, pre_text) = match without_build.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (without_build, None),
        };
        let mut core = [0u64; 3];
        let mut count = 0;
        for piece in core_text.split('.') {
            if count == 3 || piece.is_empty() || !piece.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            core[count] = piece.parse().ok()?;
            count += 1;
        }
        if count != 3 {
            return None;
        }
        let mut pre = Vec::new();
        if let Some(pre_text) = pre_text {
            for id in pre_text.split('.') {
                if id.is_empty() || !id.bytes().all(is_identifier_byte) {
                    return None;
                }
                pre.push(if id.bytes().all(|b| b.is_ascii_digit()) {
                    PreId::Numeric(id.parse().ok()?)
                } else {
                    PreId::Alpha(id.to_string())
                });
            }
        }
        Some(Self { core, pre })
    }

    fn is_prerelease(&self) -> bool {
        !self.pre.is_empty()
    }
}

fn is_identifier_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'-'
}

impl Ord for SemVer {
    /// Semver precedence: the core numerically; then a pre-release sorts BEFORE the
    /// release it precedes (`1.0.0-rc.1 < 1.0.0`); then identifier by identifier, a
    /// shorter list first when all shared identifiers are equal.
    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// True only when `candidate` is strictly newer than `current` by semver
/// precedence (`1.0.0-rc.1 < 1.0.0-rc.2 < 1.0.0 < 1.0.1`). Unparseable input is
/// never "newer", so a malformed tag can never authorise an install.
pub fn is_strictly_newer(candidate: &str, current: &str) -> bool {
    match (SemVer::parse(candidate), SemVer::parse(current)) {
        (Some(c), Some(cur)) => c > cur,
        _ => false,
    }
}

/// Whether `version` is a valid semantic version with a pre-release part.
pub fn is_prerelease(version: &str) -> bool {
    SemVer::parse(version).is_some_and(|v| v.is_prerelease())
}

/// Whether an app running `current` may be offered `candidate` at all: a stable
/// app takes stable releases only; an app that is itself a pre-release (a tester
/// build) takes pre-releases too. The version must still be strictly newer.
pub fn release_is_offered(candidate: &str, current: &str) -> bool {
    match (SemVer::parse(candidate), SemVer::parse(current)) {
        (Some(c), Some(cur)) => (!c.is_prerelease() || cur.is_prerelease()) && c > cur,
        _ => false,
    }
}

/// The version in a release installer's file name, as the release workflow names
/// them: `kai_<version>_<arch>...` (`.deb`, `.AppImage`, NSIS `.exe`, `.msi`,
/// `.dmg`) or `kai-<version>-<release>.<arch>.rpm`. RPM versions cannot hold a `-`, so
/// a pre-release there is spelled with `~` (`kai-1.0.0~rc.1-1.x86_64.rpm`, which also
/// makes rpm order it before `1.0.0`); it is read back as `1.0.0-rc.1`. `None` for any
/// other name or a version that is not a semantic version.
pub fn installer_version(file_name: &str) -> Option<String> {
    let version = match file_name.strip_prefix("kai_") {
        Some(rest) => {
            let version = rest.split('_').next()?;
            // The name must go on after the version (arch, extension): a bare
            // `kai_1.2.3` is no installer.
            if version.len() == rest.len() {
                return None;
            }
            version.to_string()
        }
        None => {
            // kai-<version>-<release>.<arch>.rpm: the release number has no `-`.
            let rest = file_name.strip_prefix("kai-")?;
            let (version, release) = rest.rsplit_once('-')?;
            let release_number = release.split('.').next().unwrap_or("");
            if release_number.is_empty()
                || !release_number.bytes().all(|b| b.is_ascii_alphanumeric())
            {
                return None;
            }
            version.replace('~', "-")
        }
    };
    SemVer::parse(&version)?;
    Some(version)
}

/// Whether the release may be installed over `current`, decided from SIGNED data.
///
/// `signed_asset_name` must be a name the verified `SHA256SUMS` lists (call this
/// after [`trusted_digest_for`]): the version it carries is covered by the release
/// signature. The tag in the download URL is not: anyone able to publish a
/// release chooses it, so a validly signed OLD installer could be re-published
/// under a new tag. The tag must therefore name the same version as the signed
/// name, and the signed version, never the tag alone, must be strictly newer.
pub fn check_update_version(
    signed_asset_name: &str,
    url_tag: &str,
    current: &str,
) -> Result<(), UpdateVerifyError> {
    let signed = installer_version(signed_asset_name)
        .ok_or_else(|| UpdateVerifyError::NoSignedVersion(signed_asset_name.to_string()))?;
    let tag_version = url_tag.trim().trim_start_matches(['v', 'V']);
    if tag_version != signed {
        return Err(UpdateVerifyError::VersionMismatch {
            signed,
            tag: url_tag.to_string(),
        });
    }
    if !is_strictly_newer(&signed, current) {
        return Err(UpdateVerifyError::NotNewer {
            signed,
            current: current.to_string(),
        });
    }
    if !release_is_offered(&signed, current) {
        return Err(UpdateVerifyError::PrereleaseNotOffered {
            signed,
            current: current.to_string(),
        });
    }
    Ok(())
}

/// Lowercase hex of a digest, as `sha256sum` prints it (handed to the install helper).
pub fn digest_hex(digest: &[u8; 32]) -> String {
    to_hex(digest)
}

/// Whether `segment` is a plain release tag or asset name: letters, digits and
/// `. _ - + ~` only, and not `.` or `..`. No `%` (so nothing decodes into a
/// separator or a dot segment later), no slash or backslash, no query or fragment.
pub fn is_safe_release_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment.len() <= 255
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+' | b'~'))
}

/// The release tag in `https://github.com/<owner>/<repo>/releases/download/<tag>/<file>`.
/// `None` unless exactly `<tag>/<file>` follow, both safe segments
/// ([`is_safe_release_segment`]).
pub fn release_tag(asset_url: &str) -> Option<&str> {
    let (_, rest) = asset_url.split_once("/releases/download/")?;
    let (tag, file) = rest.split_once('/')?;
    (is_safe_release_segment(tag) && is_safe_release_segment(file)).then_some(tag)
}

/// URL of `file_name` in the same release as `asset_url` (same directory).
/// `None` when the URL is not a release download or `file_name` is not a safe
/// asset name.
pub fn companion_url(asset_url: &str, file_name: &str) -> Option<String> {
    if !is_safe_release_segment(file_name) {
        return None;
    }
    release_tag(asset_url)?;
    let base = asset_url.rsplit_once('/')?.0;
    Some(format!("{base}/{file_name}"))
}

/// Whether a redirect hop may be followed: HTTPS and an allow-listed host only.
pub fn redirect_allowed(scheme: &str, host: Option<&str>, allowed_hosts: &[&str]) -> bool {
    scheme == "https"
        && host.is_some_and(|h| allowed_hosts.iter().any(|a| h.eq_ignore_ascii_case(a)))
}
