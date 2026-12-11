//! Update integrity and authenticity checks (SEC-02). Pure functions: no network.
//!
//! cargo test --manifest-path src-tauri/Cargo.toml --test update_verify
#![cfg(feature = "tauri")]

use kai::update_verify::*;
use ring::rand::SystemRandom;
use ring::signature::{Ed25519KeyPair, KeyPair};

/// Produced by Node's `crypto.sign(null, ...)` (Ed25519), NOT by `ring`, so these
/// tests prove the verifier accepts what an independent signer outputs — the
/// release workflow signs with OpenSSL, a third implementation of the same standard.
const NODE_PUB_HEX: &str = "231bdfc2aa4ca5b8306682c85b68a7f823f2b95512d47e98c83d72d0b155d07b";
const NODE_SUMS: &str =
    "d0bd1de4000d69caa41ef8e3b5e0b8d0bca0c2cd1f1e3b8b8a5a2f8e1c9b7a65  kai_9.9.9_x64-setup.exe\n";
const NODE_SIG_HEX: &str = "0f49bb2ec6b2c8a5430a15f5cd77acd570952f5d0826726d0f9c04c62b7fc75838f088dd5b89044dfcbdae4e4ec9032ace024f6e2fc1dec8861ccb25112a430d";

fn unhex(hex: &str) -> Vec<u8> {
    (0..hex.len() / 2)
        .map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).unwrap())
        .collect()
}

fn node_key() -> [u8; 32] {
    unhex(NODE_PUB_HEX).try_into().unwrap()
}

/// A fresh keypair signing `message` with `ring`.
fn ring_sign(message: &[u8]) -> ([u8; 32], Vec<u8>) {
    let pkcs8 = Ed25519KeyPair::generate_pkcs8(&SystemRandom::new()).unwrap();
    let pair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
    let public: [u8; 32] = pair.public_key().as_ref().try_into().unwrap();
    (public, pair.sign(message).as_ref().to_vec())
}

fn sha256_hex_of(bytes: &[u8]) -> String {
    let mut stream = Sha256Stream::new();
    stream.update(bytes).unwrap();
    stream.finish().iter().map(|b| format!("{b:02x}")).collect()
}

#[test]
fn the_compiled_in_release_key_is_a_valid_32_byte_key() {
    let key = embedded_public_key().expect("update-public-key.hex must hold 64 hex characters");
    assert_ne!(key, [0u8; 32]);
}

#[test]
fn accepts_a_signature_made_by_an_independent_ed25519_implementation() {
    let digest = trusted_digest_for(
        &node_key(),
        NODE_SUMS.as_bytes(),
        &unhex(NODE_SIG_HEX),
        "kai_9.9.9_x64-setup.exe",
    )
    .expect("a valid signature over the checksums must verify");
    assert_eq!(
        digest
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>(),
        "d0bd1de4000d69caa41ef8e3b5e0b8d0bca0c2cd1f1e3b8b8a5a2f8e1c9b7a65"
    );
}

#[test]
fn rejects_tampered_checksums_wrong_key_and_malformed_signatures() {
    let sig = unhex(NODE_SIG_HEX);
    let name = "kai_9.9.9_x64-setup.exe";

    // One changed digit: an attacker swapping the hash for a malicious installer.
    let tampered = NODE_SUMS.replacen("d0bd", "d0be", 1);
    assert_eq!(
        trusted_digest_for(&node_key(), tampered.as_bytes(), &sig, name),
        Err(UpdateVerifyError::BadSignature)
    );
    // A different (attacker's) key.
    let (other_key, _) = ring_sign(b"x");
    assert_eq!(
        trusted_digest_for(&other_key, NODE_SUMS.as_bytes(), &sig, name),
        Err(UpdateVerifyError::BadSignature)
    );
    // Truncated, empty and flipped signatures.
    assert_eq!(
        trusted_digest_for(&node_key(), NODE_SUMS.as_bytes(), &sig[..63], name),
        Err(UpdateVerifyError::BadSignature)
    );
    assert_eq!(
        trusted_digest_for(&node_key(), NODE_SUMS.as_bytes(), &[], name),
        Err(UpdateVerifyError::BadSignature)
    );
    let mut flipped = sig.clone();
    flipped[10] ^= 1;
    assert_eq!(
        trusted_digest_for(&node_key(), NODE_SUMS.as_bytes(), &flipped, name),
        Err(UpdateVerifyError::BadSignature)
    );
}

#[test]
fn a_correctly_signed_document_does_not_vouch_for_an_unlisted_file() {
    let sums = format!("{}  kai_1.0.0_x64-setup.exe\n", "ab".repeat(32));
    let (key, sig) = ring_sign(sums.as_bytes());
    assert_eq!(
        trusted_digest_for(&key, sums.as_bytes(), &sig, "kai_1.0.0_x64.dmg"),
        Err(UpdateVerifyError::NotListed(
            "kai_1.0.0_x64.dmg".to_string()
        ))
    );
    assert!(trusted_digest_for(&key, sums.as_bytes(), &sig, "kai_1.0.0_x64-setup.exe").is_ok());
}

#[test]
fn parses_sha256sum_output_strictly() {
    let a = "11".repeat(32);
    let b = "22".repeat(32);
    let text = format!(
        "{a}  plain.exe\r\n{b} *binary.msi\n\
         {upper}  UPPER.dmg\n\
         not-a-digest  junk.deb\n\
         {a}  dir/escape.exe\n\
         {a}  ..\\escape2.exe\n\
         {a}\n\
         \n",
        upper = "AB".repeat(32)
    );
    let parsed = parse_checksums(&text);
    assert_eq!(parsed.len(), 3, "{parsed:?}");
    assert_eq!(parsed["plain.exe"], [0x11; 32]);
    assert_eq!(parsed["binary.msi"], [0x22; 32]);
    assert_eq!(parsed["UPPER.dmg"], [0xab; 32]);
}

#[test]
fn a_file_listed_twice_with_different_digests_can_never_verify() {
    let text = format!(
        "{}  twice.exe\n{}  twice.exe\n{}  once.exe\n{}  same.exe\n{}  same.exe\n",
        "11".repeat(32),
        "22".repeat(32),
        "33".repeat(32),
        "44".repeat(32),
        "44".repeat(32)
    );
    let parsed = parse_checksums(&text);
    assert!(!parsed.contains_key("twice.exe"));
    assert!(parsed.contains_key("once.exe"));
    assert!(
        parsed.contains_key("same.exe"),
        "identical duplicates are harmless"
    );
}

#[test]
fn hashes_installers_incrementally_and_detects_a_swapped_file() {
    // SHA-256("abc") from FIPS 180-2.
    assert_eq!(
        sha256_hex_of(b"abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    let mut stream = Sha256Stream::new();
    stream.update(b"a").unwrap();
    stream.update(b"bc").unwrap();
    assert_eq!(stream.bytes(), 3);
    let digest = stream.finish();
    assert!(check_digest(&digest, &digest).is_ok());
    let mut other = digest;
    other[0] ^= 1;
    assert!(matches!(
        check_digest(&digest, &other),
        Err(UpdateVerifyError::HashMismatch { .. })
    ));
}

#[test]
fn hashes_a_file_on_disk() {
    let dir = std::env::temp_dir().join(format!("kai-verify-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("installer.bin");
    // Larger than the read buffer so more than one read is exercised.
    let content: Vec<u8> = (0..700_000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(&path, &content).unwrap();
    let from_file = sha256_file(&path).unwrap();
    let mut direct = Sha256Stream::new();
    direct.update(&content).unwrap();
    assert_eq!(from_file, direct.finish());
    assert!(matches!(
        sha256_file(&dir.join("missing.bin")),
        Err(UpdateVerifyError::Io(_))
    ));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn only_a_strictly_newer_release_may_be_installed() {
    assert!(is_strictly_newer("v0.2.4", "0.2.3"));
    assert!(is_strictly_newer("0.3.0", "0.2.9"));
    assert!(is_strictly_newer("v1.0.0", "0.99.99"));
    assert!(
        is_strictly_newer("v0.10.0", "0.9.0"),
        "numeric, not lexicographic"
    );
    // Same or older: a replayed (validly signed) old release must not install.
    assert!(!is_strictly_newer("v0.2.3", "0.2.3"));
    assert!(!is_strictly_newer("v0.2.2", "0.2.3"));
    assert!(!is_strictly_newer("v0.1.9", "0.2.3"));
    // A pre-release of the current version is not newer.
    assert!(!is_strictly_newer("v0.2.3-rc.1", "0.2.3"));
    // Malformed input never authorises anything.
    for bad in [
        "",
        "v",
        "latest",
        "v1.x.0",
        "..",
        "v-1.0.0",
        "1.0",
        "1.0.0.0",
        "1..0",
        "1.0.0-",
        "1.0.0-rc..1",
        "1.0.0-rc_1",
        "1.0.0+",
        "1.0.0-rc.1/x",
    ] {
        assert!(!is_strictly_newer(bad, "0.2.3"), "{bad:?}");
    }
    assert!(!is_strictly_newer("v9.9.9", "not-a-version"));
}

/// D9: semver precedence (semver.org, section 11), not "ignore the suffix".
#[test]
fn pre_releases_order_by_semver_precedence() {
    // A pre-release comes BEFORE its release, and after the previous release.
    assert!(is_strictly_newer("1.0.0", "1.0.0-rc.1"));
    assert!(!is_strictly_newer("1.0.0-rc.1", "1.0.0"));
    assert!(is_strictly_newer("1.0.0-rc.1", "0.9.9"));
    // The example chain from the specification, each strictly newer than the one before.
    let chain = [
        "1.0.0-alpha",
        "1.0.0-alpha.1",
        "1.0.0-alpha.beta",
        "1.0.0-beta",
        "1.0.0-beta.2",
        "1.0.0-beta.11",
        "1.0.0-rc.1",
        "1.0.0",
    ];
    for pair in chain.windows(2) {
        assert!(
            is_strictly_newer(pair[1], pair[0]),
            "{} > {}",
            pair[1],
            pair[0]
        );
        assert!(
            !is_strictly_newer(pair[0], pair[1]),
            "{} < {}",
            pair[0],
            pair[1]
        );
    }
    // Numeric identifiers compare as numbers: rc.10 is after rc.9.
    assert!(is_strictly_newer("v1.0.0-rc.10", "1.0.0-rc.9"));
    // Build metadata does not count.
    assert!(!is_strictly_newer("1.0.0+build.9", "1.0.0"));
    assert!(!is_strictly_newer("1.0.0-rc.1+b2", "1.0.0-rc.1+b1"));
    assert!(is_prerelease("1.0.0-rc.1"));
    assert!(is_prerelease("v2.0.0-beta+build"));
    assert!(!is_prerelease("1.0.0"));
    assert!(!is_prerelease("1.0.0+build"));
    assert!(!is_prerelease("nonsense-rc"));
}

/// D9: a stable install is offered stable releases only; a pre-release install
/// (a tester) is offered pre-releases and releases. Always strictly newer.
#[test]
fn only_a_pre_release_install_takes_pre_releases() {
    assert!(release_is_offered("1.0.0", "0.2.3"));
    assert!(!release_is_offered("1.0.0-rc.1", "0.2.3"));
    assert!(release_is_offered("1.0.0-rc.2", "1.0.0-rc.1"));
    assert!(release_is_offered("1.0.0", "1.0.0-rc.1"));
    assert!(release_is_offered("1.1.0-beta.1", "1.0.0-rc.1"));
    assert!(!release_is_offered("1.0.0-rc.1", "1.0.0-rc.1"));
    assert!(!release_is_offered("1.0.0-rc.1", "1.0.0"));
    assert!(!release_is_offered("garbage", "1.0.0-rc.1"));

    // And the signed-name decision applies the same rule.
    assert_eq!(
        check_update_version("kai_1.0.0-rc.1_x64-setup.exe", "v1.0.0-rc.1", "0.2.3"),
        Err(UpdateVerifyError::PrereleaseNotOffered {
            signed: "1.0.0-rc.1".into(),
            current: "0.2.3".into()
        })
    );
    assert_eq!(
        check_update_version("kai_1.0.0-rc.2_x64-setup.exe", "v1.0.0-rc.2", "1.0.0-rc.1"),
        Ok(())
    );
    assert_eq!(
        check_update_version("kai_1.0.0_x64-setup.exe", "v1.0.0", "1.0.0-rc.2"),
        Ok(())
    );
    // An rpm spells the pre-release with "~"; the tag with "-".
    assert_eq!(
        check_update_version("kai-1.0.0~rc.2-1.x86_64.rpm", "v1.0.0-rc.2", "1.0.0-rc.1"),
        Ok(())
    );
}

#[test]
fn derives_the_signed_checksum_urls_from_the_installer_url() {
    let url = "https://github.com/surajthaqurie/kai-terminal/releases/download/v0.2.4/kai_0.2.4_x64-setup.exe";
    assert_eq!(release_tag(url), Some("v0.2.4"));
    assert_eq!(
        companion_url(url, "SHA256SUMS").as_deref(),
        Some("https://github.com/surajthaqurie/kai-terminal/releases/download/v0.2.4/SHA256SUMS")
    );
    assert_eq!(release_tag("https://github.com/x/y/archive/main.zip"), None);
    assert_eq!(
        companion_url("https://example.test/file.exe", "SHA256SUMS"),
        None
    );
}

/// L3: the tag and the companion file name are plain names, never a path.
#[test]
fn the_release_tag_and_companion_names_are_plain_segments() {
    let base = "https://github.com/surajthaqurie/kai-terminal/releases/download";
    for bad in [
        format!("{base}/../x.exe"),
        format!("{base}/./x.exe"),
        format!("{base}/%2e%2e/x.exe"),
        format!("{base}/v1%2fx/kai.exe"),
        format!("{base}/v1/sub/kai.exe"),
        format!("{base}//kai.exe"),
        format!("{base}/v1/"),
        format!("{base}/v1/kai.exe?x=1"),
        format!("{base}/v1\\x/kai.exe"),
    ] {
        assert_eq!(release_tag(&bad), None, "{bad}");
        assert_eq!(companion_url(&bad, "SHA256SUMS"), None, "{bad}");
    }
    let good = format!("{base}/v1.0.0-rc.1/kai-1.0.0~rc.1-1.x86_64.rpm");
    assert_eq!(release_tag(&good), Some("v1.0.0-rc.1"));
    for bad_name in [
        "",
        ".",
        "..",
        "../SHA256SUMS",
        "a/b",
        "a\\b",
        "%2e%2e",
        "SUMS?x",
        "SUMS#x",
    ] {
        assert_eq!(companion_url(&good, bad_name), None, "{bad_name:?}");
    }
    assert_eq!(
        companion_url(&good, "SHA256SUMS.sig").as_deref(),
        Some(format!("{base}/v1.0.0-rc.1/SHA256SUMS.sig").as_str())
    );
    for ok in [
        "v1.2.3",
        "kai_1.2.3_x64-setup.exe",
        "kai-1.0.0~rc.1-1.x86_64.rpm",
        "a+b",
    ] {
        assert!(is_safe_release_segment(ok), "{ok}");
    }
}

#[test]
fn redirects_stay_on_https_and_allow_listed_hosts() {
    let hosts = ["github.com", "objects.githubusercontent.com"];
    assert!(redirect_allowed("https", Some("github.com"), &hosts));
    assert!(redirect_allowed(
        "https",
        Some("OBJECTS.githubusercontent.com"),
        &hosts
    ));
    assert!(
        !redirect_allowed("http", Some("github.com"), &hosts),
        "no downgrade to http"
    );
    assert!(!redirect_allowed("https", Some("evil.example"), &hosts));
    assert!(!redirect_allowed(
        "https",
        Some("github.com.evil.example"),
        &hosts
    ));
    assert!(!redirect_allowed("https", None, &hosts));
}

/// Interop check against the REAL release signing output (CI2-06).
///
/// `scripts/sign-release-checksums.sh` signs with OpenSSL; the app verifies with `ring`.
/// This test needs that script's output, so it is `#[ignore]`d by default (reported as
/// ignored, never as passed) and fails when it is run without it:
///
/// - `KAI_TEST_SIGNED_RELEASE_DIR`: a folder holding `SHA256SUMS` and `SHA256SUMS.sig`
///   (the script's output, or a downloaded release). Required.
/// - `KAI_TEST_SIGNED_RELEASE_FILE`: an installer listed in it (default: the first entry).
/// - `KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE`: the public key (64 hex characters) to
///   verify with. Unset, the key compiled into the app is used, as the release workflow's
///   `updater-interop` job does with the real release key. ci.yml sets it to a throwaway
///   key it signs with on every run, so the OpenSSL-to-ring path is proven on each PR.
///
/// ```text
/// KAI_TEST_SIGNED_RELEASE_DIR=/path/to/out cargo test --features gui-test \
///   --test update_verify -- --ignored verifies_the_openssl_signed_release_files
/// ```
#[test]
#[ignore = "needs KAI_TEST_SIGNED_RELEASE_DIR (release signing output); CI runs it with --ignored"]
fn verifies_the_openssl_signed_release_files() {
    let dir = std::env::var_os("KAI_TEST_SIGNED_RELEASE_DIR").expect(
        "test prerequisite missing: KAI_TEST_SIGNED_RELEASE_DIR must name a folder with \
         SHA256SUMS and SHA256SUMS.sig (output of scripts/sign-release-checksums.sh)",
    );
    let dir = std::path::PathBuf::from(dir);
    let sums = std::fs::read(dir.join("SHA256SUMS")).expect("SHA256SUMS in the signed folder");
    let sig = std::fs::read(dir.join("SHA256SUMS.sig")).expect("SHA256SUMS.sig in the folder");
    let listed = String::from_utf8_lossy(&sums).to_string();
    let name = std::env::var("KAI_TEST_SIGNED_RELEASE_FILE").unwrap_or_else(|_| {
        listed
            .lines()
            .next()
            .and_then(|l| l.get(66..))
            .expect("SHA256SUMS lists at least one installer")
            .to_string()
    });
    let key: [u8; 32] = match std::env::var_os("KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE") {
        Some(file) => {
            let hex = std::fs::read_to_string(file).expect("read the public key file");
            unhex(hex.trim()).try_into().expect("a 32-byte public key")
        }
        None => embedded_public_key().expect("embedded key"),
    };

    let digest = trusted_digest_for(&key, &sums, &sig, &name)
        .expect("the app must accept what the release script signed");
    // The listed hash really is the one in the document, for exactly that name.
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    assert!(
        listed.lines().any(|l| l == format!("{hex}  {name}")),
        "{name} with {hex} is not a line of SHA256SUMS"
    );

    // One changed byte in the signed document, or a signature for another key, is refused.
    let mut tampered = sums.clone();
    tampered[0] = if tampered[0] == b'0' { b'1' } else { b'0' };
    assert!(trusted_digest_for(&key, &tampered, &sig, &name).is_err());
    let mut other_key = key;
    other_key[0] ^= 0x01;
    assert!(trusted_digest_for(&other_key, &sums, &sig, &name).is_err());
    println!(
        "verified {name} against the OpenSSL-signed SHA256SUMS in {}",
        dir.display()
    );
}

#[test]
fn reads_the_version_from_every_installer_name_the_release_ships() {
    for (name, version) in [
        ("kai_0.2.4_x64-setup.exe", "0.2.4"),
        ("kai_0.2.4_arm64-setup.exe", "0.2.4"),
        ("kai_0.2.4_x64_en-US.msi", "0.2.4"),
        ("kai_0.2.4_aarch64.dmg", "0.2.4"),
        ("kai_0.2.4_x64.dmg", "0.2.4"),
        ("kai_0.2.4_amd64.deb", "0.2.4"),
        ("kai_0.2.4_arm64.deb", "0.2.4"),
        ("kai_0.2.4_amd64.AppImage", "0.2.4"),
        ("kai-0.2.4-1.x86_64.rpm", "0.2.4"),
        ("kai_1.0.0-rc.1_x64-setup.exe", "1.0.0-rc.1"),
        // rpm versions cannot hold "-": a pre-release is spelled with "~" there.
        ("kai-1.0.0~rc.1-1.x86_64.rpm", "1.0.0-rc.1"),
        ("kai-1.0.0-rc.1-1.aarch64.rpm", "1.0.0-rc.1"),
    ] {
        assert_eq!(installer_version(name).as_deref(), Some(version), "{name}");
    }
    for name in [
        "setup.exe",
        "kai_latest_x64-setup.exe",
        "kai_0.2.4",
        "other_0.2.4_x64-setup.exe",
        "kai__x64-setup.exe",
        "SHA256SUMS",
        "kai-setup.exe",
        "kai-0.2-1.x86_64.rpm",
        "kai-0.2.4-.x86_64.rpm",
    ] {
        assert_eq!(installer_version(name), None, "{name}");
    }
}

/// CI2-03: the downgrade decision must come from what the release key signed. A
/// signed OLD installer (with its signed SHA256SUMS) re-published under a newer tag
/// passes a tag-only check; it must not pass this one.
#[test]
fn a_signed_old_installer_republished_under_a_newer_tag_is_refused() {
    // Genuine, newer release: the signed name and the tag agree and are newer.
    assert_eq!(
        check_update_version("kai_0.2.4_x64-setup.exe", "v0.2.4", "0.2.3"),
        Ok(())
    );
    // Replay: tag v9.9.9 (unsigned, chosen by whoever publishes) on the 0.2.3 installer.
    assert!(
        is_strictly_newer("v9.9.9", "0.2.3"),
        "a tag-only check is fooled"
    );
    assert_eq!(
        check_update_version("kai_0.2.3_x64-setup.exe", "v9.9.9", "0.2.3"),
        Err(UpdateVerifyError::VersionMismatch {
            signed: "0.2.3".into(),
            tag: "v9.9.9".into()
        })
    );
    // Even with a matching tag, an old or equal signed version is a downgrade.
    assert_eq!(
        check_update_version("kai_0.2.2_x64-setup.exe", "v0.2.2", "0.2.3"),
        Err(UpdateVerifyError::NotNewer {
            signed: "0.2.2".into(),
            current: "0.2.3".into()
        })
    );
    assert!(check_update_version("kai_0.2.3_x64-setup.exe", "v0.2.3", "0.2.3").is_err());
    // A signed name without a version cannot vouch for anything.
    assert!(matches!(
        check_update_version("kai-setup.exe", "v9.9.9", "0.2.3"),
        Err(UpdateVerifyError::NoSignedVersion(_))
    ));
}

/// Whole chain on one signed document: a valid signature over a listing for the
/// OLD version, served from a release tagged newer, yields a digest (the file is
/// genuinely signed) but fails the version check, so nothing is downloaded.
#[test]
fn the_signed_listing_and_the_version_check_together_refuse_a_replay() {
    let old_sums = format!(
        "{}  kai_0.2.3_x64-setup.exe\n",
        sha256_hex_of(b"old installer")
    );
    let (public_key, signature) = ring_sign(old_sums.as_bytes());
    let digest = trusted_digest_for(
        &public_key,
        old_sums.as_bytes(),
        &signature,
        "kai_0.2.3_x64-setup.exe",
    )
    .expect("the old listing is genuinely signed");
    assert_eq!(digest.len(), 32);
    assert!(check_update_version("kai_0.2.3_x64-setup.exe", "v0.2.4", "0.2.3").is_err());
    // A name that is not in the signed listing never gets as far as the version check.
    assert_eq!(
        trusted_digest_for(
            &public_key,
            old_sums.as_bytes(),
            &signature,
            "kai_0.2.4_x64-setup.exe"
        ),
        Err(UpdateVerifyError::NotListed(
            "kai_0.2.4_x64-setup.exe".into()
        ))
    );
}

#[test]
fn a_digest_is_written_as_sha256sum_prints_it() {
    let mut d = [0u8; 32];
    d[0] = 0xab;
    d[31] = 0x01;
    let hex = digest_hex(&d);
    assert_eq!(hex.len(), 64);
    assert!(hex.starts_with("ab") && hex.ends_with("01"), "{hex}");
    assert_eq!(hex, hex.to_lowercase());
}
