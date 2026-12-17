/**
 * OpenPGP verification of a Node.js release's SHASUMS256.txt (CI2-08).
 *
 * fetch-node.mjs used to check the downloaded archive only against the SHASUMS256.txt served
 * beside it, so whoever could change one could change both. Node's releasers sign that file
 * (SHASUMS256.txt.sig, a detached signature). This module checks the signature against keys
 * COMMITTED to this repository (scripts/node-release-keys/), never against a key fetched with
 * the download, and accepts only a signature made by one of the pinned primary-key fingerprints
 * listed in scripts/node-release-keys/trusted-fingerprints.txt.
 *
 * It fails closed: no gpg, a missing or bad signature, an unknown or expired or revoked signer,
 * or a key file that is not what the fingerprint list says all throw. There is no switch to
 * skip it. When Node gets a new releaser, the check fails until their key is added here (see
 * scripts/node-release-keys/README.md).
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const KEYS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "node-release-keys"
);

/** A 40-hex-digit OpenPGP v4 fingerprint, upper case. */
const FINGERPRINT = /^[0-9A-F]{40}$/;

/**
 * `trusted-fingerprints.txt`: one `FINGERPRINT  Name` per line, `#` comments. Returns
 * `[{ fingerprint, name }]`; throws on a malformed line so a typo cannot pass as "no keys".
 */
export function parseTrustedFingerprints(text) {
  const out = [];
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.replace(/#.*/, "").trim();
    if (!line) continue;
    const [fingerprint, ...name] = line.split(/\s+/);
    if (!FINGERPRINT.test(fingerprint)) {
      throw new Error(
        `trusted-fingerprints.txt line ${i + 1}: "${fingerprint}" is not a fingerprint`
      );
    }
    out.push({ fingerprint, name: name.join(" ") });
  }
  if (out.length === 0) throw new Error("trusted-fingerprints.txt lists no key");
  return out;
}

/**
 * Reads gpg's machine-readable status output (`--status-fd`) of a `--verify`. A signature is
 * good only with GOODSIG and VALIDSIG and none of the failure statuses. Returns
 * `{ ok, signer, problems }`: `signer` is the PRIMARY key fingerprint (VALIDSIG's last field;
 * a releaser may sign with a subkey).
 */
export function parseVerifyStatus(status) {
  const problems = [];
  let good = false;
  let signer = null;
  let signatures = 0;
  for (const line of status.split(/\r?\n/)) {
    const m = /^\[GNUPG:\] (\S+)(?: (.*))?$/.exec(line.trim());
    if (!m) continue;
    const [, keyword, rest = ""] = m;
    const fields = rest.split(" ");
    switch (keyword) {
      case "NEWSIG":
        signatures += 1;
        break;
      case "GOODSIG":
        good = true;
        break;
      case "VALIDSIG":
        signer = (fields[9] ?? fields[0] ?? "").toUpperCase();
        break;
      case "BADSIG":
        problems.push("the signature does not match the file (BADSIG)");
        break;
      case "ERRSIG":
        problems.push(
          fields[5] === "9"
            ? `signed by a key that is not trusted here (${fields[0]}): NO_PUBKEY`
            : `the signature could not be checked (ERRSIG ${rest})`
        );
        break;
      case "EXPSIG":
        problems.push("the signature has expired (EXPSIG)");
        break;
      case "EXPKEYSIG":
        problems.push("the signing key has expired (EXPKEYSIG)");
        break;
      case "REVKEYSIG":
        problems.push("the signing key has been revoked (REVKEYSIG)");
        break;
      case "NODATA":
        problems.push("no signature found in the signature file (NODATA)");
        break;
      default:
        break;
    }
  }
  if (signatures > 1) problems.push(`expected one signature, found ${signatures}`);
  if (!good && problems.length === 0) problems.push("gpg reported no good signature");
  if (good && !signer) problems.push("gpg reported no signer fingerprint (VALIDSIG)");
  return { ok: good && signer !== null && problems.length === 0, signer, problems };
}

/**
 * The gpg to run: `gpg` on PATH, else the one Git for Windows ships. Throws when there is none
 * (fail closed: without gpg nothing is verified, so nothing is bundled).
 */
export function findGpg({ env = process.env, platform = process.platform, run = spawnSync } = {}) {
  const candidates = ["gpg"];
  if (platform === "win32") {
    for (const base of [
      env.ProgramFiles,
      env["ProgramFiles(x86)"],
      env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, "Programs"),
    ]) {
      if (base) candidates.push(path.join(base, "Git", "usr", "bin", "gpg.exe"));
    }
  }
  for (const candidate of candidates) {
    const probe = run(candidate, ["--version"], { encoding: "utf8" });
    if (probe.status === 0 && /GnuPG/.test(probe.stdout ?? "")) return candidate;
  }
  throw new Error(
    "gpg (GnuPG) is required to verify the Node.js release signature and was not found. " +
      "Install GnuPG (Linux: the gnupg package; macOS: brew install gnupg; Windows: it ships with Git for Windows)."
  );
}

/**
 * How `gpg` wants file names. Git for Windows' gpg is an MSYS program: it works on POSIX paths
 * (`/c/Users/...`) and does not reliably take `C:\Users\...` (depending on its version it cannot
 * reach its agent, or imports no key at all). It is told apart from a native Windows gpg by the
 * home folder it reports in `--version`. Everywhere else a path is passed as it is.
 */
export function gpgPathStyle(gpg, { platform = process.platform, run = spawnSync } = {}) {
  if (platform !== "win32") return (p) => p;
  const version = run(gpg, ["--version"], { encoding: "utf8" }).stdout ?? "";
  if (!/^Home: \//m.test(version)) return (p) => p;
  return (p) =>
    p.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replace(/\\/g, "/");
}

function gpgRun(gpg, home, args, input) {
  return spawnSync(gpg, ["--homedir", home, "--batch", "--no-tty", "--no-autostart", ...args], {
    encoding: "utf8",
    input,
  });
}

/**
 * Imports the committed key files into an empty, throwaway keyring and checks that its primary
 * keys are EXACTLY the trusted fingerprints: a key file swapped for another key, or an extra
 * key, fails here before any signature is looked at.
 */
function importTrustedKeys(gpg, toGpgPath, home, keysDir, trusted) {
  const files = fs
    .readdirSync(keysDir)
    .filter((f) => f.endsWith(".asc"))
    .map((f) => path.join(keysDir, f));
  if (files.length === 0) throw new Error(`no key files (*.asc) in ${keysDir}`);
  // gpg's exit status is not the test here: an import that cannot reach a gpg-agent (none is
  // started) can exit non-zero although every public key was imported. What counts is the exact
  // key set checked below.
  const imported = gpgRun(gpg, home, ["--import", ...files.map(toGpgPath)]);
  const listing = gpgRun(gpg, home, ["--with-colons", "--fingerprint", "--list-keys"]);
  const primaries = new Set();
  const lines = listing.stdout.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("pub:")) continue;
    const fpr = lines.slice(i + 1).find((l) => l.startsWith("fpr:"));
    if (fpr) primaries.add(fpr.split(":")[9].toUpperCase());
  }
  const expected = new Set(trusted.map((t) => t.fingerprint));
  const extra = [...primaries].filter((f) => !expected.has(f));
  const missing = [...expected].filter((f) => !primaries.has(f));
  if (extra.length || missing.length) {
    throw new Error(
      `the key files in ${keysDir} do not match trusted-fingerprints.txt` +
        (extra.length ? `; keys not listed: ${extra.join(", ")}` : "") +
        (missing.length ? `; listed keys with no key file: ${missing.join(", ")}` : "") +
        (imported.status !== 0
          ? ` (gpg --import: ${(imported.stderr ?? "").trim().split(/\r?\n/).join("; ")})`
          : "")
    );
  }
}

/**
 * Verifies `signature` (a detached OpenPGP signature, bytes) over `data` (bytes) against the
 * keys in `keysDir`. Returns `{ signer, name }` of the trusted key that signed it; throws
 * otherwise. Nothing persists: the keyring is a temporary directory, removed afterwards.
 */
export function verifyDetachedSignature({ data, signature, keysDir = KEYS_DIR, gpg = findGpg() }) {
  if (!signature || signature.length === 0)
    throw new Error("the signature file is missing or empty");
  const trusted = parseTrustedFingerprints(
    fs.readFileSync(path.join(keysDir, "trusted-fingerprints.txt"), "utf8")
  );
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "kai-gpg-"));
  const homeDir = path.join(work, "home");
  fs.mkdirSync(homeDir, { mode: 0o700 });
  const toGpgPath = gpgPathStyle(gpg);
  const home = toGpgPath(homeDir);
  try {
    importTrustedKeys(gpg, toGpgPath, home, keysDir, trusted);
    const dataFile = path.join(work, "data");
    const sigFile = path.join(work, "data.sig");
    fs.writeFileSync(dataFile, data);
    fs.writeFileSync(sigFile, signature);
    const verify = gpgRun(gpg, home, [
      "--status-fd",
      "1",
      "--verify",
      toGpgPath(sigFile),
      toGpgPath(dataFile),
    ]);
    const result = parseVerifyStatus(verify.stdout ?? "");
    if (verify.status !== 0 || !result.ok) {
      const why = result.problems.length
        ? result.problems.join("; ")
        : `gpg exited ${verify.status}`;
      throw new Error(`signature verification failed: ${why}`);
    }
    const match = trusted.find((t) => t.fingerprint === result.signer);
    if (!match) {
      // Unreachable while the keyring holds only trusted keys; kept so the rule is explicit.
      throw new Error(`signed by ${result.signer}, which is not a trusted Node.js release key`);
    }
    return { signer: match.fingerprint, name: match.name };
  } finally {
    try {
      execFileSync(
        gpg.replace(/gpg(\.exe)?$/i, "gpgconf$1"),
        ["--homedir", home, "--kill", "all"],
        {
          stdio: "ignore",
        }
      );
    } catch {
      // No agent was started (--no-autostart).
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
}
