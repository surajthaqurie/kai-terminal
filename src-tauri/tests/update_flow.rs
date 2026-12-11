//! The download -> verify -> launch gate of the updater (SEC-02), on real files.
//!
//! These are the two steps that decide whether an installer may ever run:
//! `finalize_verified_download` (hash must equal the SIGNED digest) and
//! `ensure_installer_verified` (the launch gate, re-hashing the file on disk).
//!
//! cargo test --manifest-path src-tauri/Cargo.toml --test update_flow
#![cfg(feature = "tauri")]

use kai::update_verify::Sha256Stream;
use kai::updater::{
    ensure_installer_verified, ensure_update_download_dir, finalize_verified_download,
};
use std::path::PathBuf;

fn digest_of(bytes: &[u8]) -> [u8; 32] {
    let mut stream = Sha256Stream::new();
    stream.update(bytes).unwrap();
    stream.finish()
}

/// A unique pair of `.part` / final paths inside the real private update directory.
fn paths(tag: &str) -> (PathBuf, PathBuf) {
    let dir = ensure_update_download_dir().unwrap();
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    (
        dir.join(format!("kai-update-flowtest-{tag}-{stamp}.exe.part")),
        dir.join(format!("kai-update-flowtest-{tag}-{stamp}.exe")),
    )
}

#[test]
fn an_installer_matching_the_signed_digest_is_kept_and_launchable() {
    let (part, dest) = paths("ok");
    let bytes = b"genuine installer bytes";
    std::fs::write(&part, bytes).unwrap();
    let signed = digest_of(bytes);

    finalize_verified_download(&part, &dest, &signed, &digest_of(bytes)).unwrap();

    assert!(!part.exists(), "the .part file is renamed into place");
    assert!(dest.is_file());
    ensure_installer_verified(&dest).expect("a verified installer passes the launch gate");
    let _ = std::fs::remove_file(&dest);
}

#[test]
fn an_installer_that_does_not_match_the_signed_digest_is_deleted_and_never_launchable() {
    let (part, dest) = paths("mismatch");
    std::fs::write(&part, b"malicious installer").unwrap();
    let signed = digest_of(b"the installer the release actually signed");

    let err = finalize_verified_download(&part, &dest, &signed, &digest_of(b"malicious installer"))
        .expect_err("a hash that is not the signed one must be refused");

    assert!(err.to_string().contains("could not be verified"), "{err}");
    assert!(err.to_string().contains("Nothing was run"), "{err}");
    assert!(!part.exists(), "the unverified bytes are deleted");
    assert!(!dest.exists(), "nothing is put in place");
    assert!(ensure_installer_verified(&dest).is_err());
}

#[test]
fn the_launch_gate_refuses_a_file_this_session_never_verified() {
    // E.g. a file dropped into the folder by something else, or left by an older session.
    let (_, dest) = paths("foreign");
    std::fs::write(&dest, b"planted installer").unwrap();

    let err = ensure_installer_verified(&dest).expect_err("unverified files never launch");

    assert!(
        err.to_string().contains("not downloaded and verified"),
        "{err}"
    );
    assert!(
        dest.exists(),
        "a file we did not download is left alone, not deleted"
    );
    let _ = std::fs::remove_file(&dest);
}

#[test]
fn a_file_swapped_after_verification_is_refused_and_removed_at_launch() {
    let (part, dest) = paths("swap");
    let bytes = b"genuine installer bytes";
    std::fs::write(&part, bytes).unwrap();
    let signed = digest_of(bytes);
    finalize_verified_download(&part, &dest, &signed, &signed).unwrap();
    ensure_installer_verified(&dest).unwrap();

    // Anything that can write the file between verification and launch.
    std::fs::write(&dest, b"swapped for something else").unwrap();

    let err = ensure_installer_verified(&dest).expect_err("the re-hash must catch the swap");
    assert!(err.to_string().contains("could not be verified"), "{err}");
    assert!(!dest.exists(), "the tampered file is deleted");
    assert!(
        ensure_installer_verified(&dest).is_err(),
        "and it is no longer on the verified list"
    );
}

#[test]
fn a_missing_file_is_not_launchable() {
    let (_, dest) = paths("missing");
    assert!(ensure_installer_verified(&dest).is_err());
}

/// D7, N-1 -> N on Linux, end to end and offline: a release published the way the
/// release workflow publishes one (an installer, `SHA256SUMS` written and signed by
/// `scripts/sign-release-checksums.sh` with OpenSSL), installed over the running
/// version through every step the app takes after its HTTP requests:
///
/// URL and file-name checks -> release tag -> signed checksums (Ed25519) -> the
/// signed version decides newer / pre-release -> the installer streamed into the
/// private update folder and hashed -> kept only if it matches -> launch gate ->
/// the real AppImage install helper replaces the running AppImage -> the new one
/// is started. Then the same release with one changed byte must stop at the
/// signature.
///
/// Not covered here (and therefore a release checklist step, RELEASE_GUIDE.md 5):
/// the HTTP layer (GitHub's API and asset redirects through `reqwest`), the
/// frontend's choice of asset, and real `.deb`/`.rpm`/`.msi`/`.dmg` installs.
///
/// Needs KAI_TEST_UPDATE_FIXTURE_DIR (SHA256SUMS, SHA256SUMS.sig and one
/// `kai_<version>_amd64.AppImage` stand-in that writes "$KAI_E2E_MARKER" when run)
/// and KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE. ci.yml builds both with a
/// throwaway key and runs it with `--ignored --exact`.
#[cfg(target_os = "linux")]
#[test]
#[ignore = "needs KAI_TEST_UPDATE_FIXTURE_DIR (a locally signed fixture release); CI runs it with --ignored"]
fn updates_n_minus_1_to_n_from_a_signed_local_release() {
    use kai::update_verify::{
        check_update_version, digest_hex, release_is_offered, release_tag, trusted_digest_for,
    };
    use kai::updater::{
        sanitize_update_filename, validate_update_asset_url, LINUX_APPIMAGE_INSTALL_SCRIPT,
    };
    use std::io::{Read, Write};

    let fixture = PathBuf::from(
        std::env::var_os("KAI_TEST_UPDATE_FIXTURE_DIR")
            .expect("KAI_TEST_UPDATE_FIXTURE_DIR must name the signed fixture release"),
    );
    let key_hex = std::fs::read_to_string(
        std::env::var_os("KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE")
            .expect("KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE must name the fixture's public key"),
    )
    .unwrap();
    let key: [u8; 32] = (0..32)
        .map(|i| u8::from_str_radix(&key_hex.trim()[i * 2..i * 2 + 2], 16).unwrap())
        .collect::<Vec<u8>>()
        .try_into()
        .unwrap();
    let name = std::fs::read_dir(&fixture)
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .find(|n| n.ends_with(".AppImage"))
        .expect("the fixture release holds an AppImage");
    let version = name
        .strip_prefix("kai_")
        .and_then(|r| r.split('_').next())
        .unwrap()
        .to_string();
    // N-1: the version this test binary is (the app being updated).
    let current = env!("CARGO_PKG_VERSION");

    // 1. The asset URL and file name the frontend hands over.
    let url = format!(
        "https://github.com/surajthaqurie/kai-terminal/releases/download/v{version}/{name}"
    );
    validate_update_asset_url(&url).expect("a release asset URL");
    let safe_name = sanitize_update_filename(&name).expect("an installer file name");
    let tag = release_tag(&url).expect("a release tag");
    assert!(
        release_is_offered(tag, current),
        "v{version} is offered over {current}"
    );

    // 2. The signed checksums, then the version decision from the SIGNED name.
    let sums = std::fs::read(fixture.join("SHA256SUMS")).unwrap();
    let sig = std::fs::read(fixture.join("SHA256SUMS.sig")).unwrap();
    let expected = trusted_digest_for(&key, &sums, &sig, &safe_name)
        .expect("the app accepts the release the signing script signed");
    check_update_version(&safe_name, tag, current).expect("N is newer than N-1");

    // 3. "Download": stream into the private folder's .part file, hashing as it goes.
    let dir = ensure_update_download_dir().unwrap();
    let dest = dir.join(format!("kai-update-e2e-{}-{safe_name}", std::process::id()));
    let part = dest.with_extension("AppImage.part");
    let mut source = std::fs::File::open(fixture.join(&name)).unwrap();
    let mut sink = std::fs::File::create(&part).unwrap();
    let mut stream = Sha256Stream::new();
    let mut buf = [0u8; 4096];
    loop {
        let n = source.read(&mut buf).unwrap();
        if n == 0 {
            break;
        }
        stream.update(&buf[..n]).unwrap();
        sink.write_all(&buf[..n]).unwrap();
    }
    drop(sink);
    finalize_verified_download(&part, &dest, &expected, &stream.finish())
        .expect("the downloaded bytes are the signed bytes");
    let digest = ensure_installer_verified(&dest).expect("the launch gate passes");

    // 4. The real AppImage helper replaces the running N-1 AppImage and starts N.
    let work = std::env::temp_dir().join(format!("kai-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work).unwrap();
    let running = work.join("kai.AppImage");
    std::fs::write(&running, format!("#!/bin/sh\n# kai {current}\n")).unwrap();
    let marker = work.join("started");
    let log = work.join("update-helper.log");
    let mut quit = std::process::Command::new("true").spawn().unwrap();
    let pid = quit.id();
    quit.wait().unwrap(); // the old Kai has exited
    let status = std::process::Command::new("sh")
        .args(["-c", LINUX_APPIMAGE_INSTALL_SCRIPT, "kai-update"])
        .arg(pid.to_string())
        .arg(&dest)
        .arg(&running)
        .arg(digest_hex(&digest))
        .arg(&log)
        .env("KAI_E2E_MARKER", &marker)
        .status()
        .unwrap();
    assert!(status.success());
    let log_text = std::fs::read_to_string(&log).unwrap_or_default();
    assert!(log_text.contains("installed"), "{log_text}");
    assert_eq!(
        std::fs::read(&running).unwrap(),
        std::fs::read(fixture.join(&name)).unwrap(),
        "the running AppImage is now release N"
    );
    assert!(!dest.exists(), "the download was moved into place");
    let mut started = false;
    for _ in 0..100 {
        if marker.exists() {
            started = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    assert!(started, "the helper started the new version");

    // 5. The same release with one changed byte in SHA256SUMS stops at the signature.
    let mut tampered = sums.clone();
    tampered[0] = if tampered[0] == b'0' { b'1' } else { b'0' };
    assert!(trusted_digest_for(&key, &tampered, &sig, &safe_name).is_err());
    let _ = std::fs::remove_dir_all(&work);
    println!("updated {current} -> {version} from the signed fixture release");
}
