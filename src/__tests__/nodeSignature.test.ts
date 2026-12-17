/**
 * OpenPGP verification of the bundled Node.js release (CI2-08): scripts/verify-node-signature.mjs.
 *
 * The status parser is tested on its own; everything else runs the real gpg against committed
 * fixtures (src/__tests__/fixtures/node-signature/, throwaway TEST ONLY keys) and against the
 * real, committed Node.js release keys with the real signed SHASUMS256.txt of the pinned
 * release. gpg is a prerequisite: skipped (and listed as skipped) without it locally, and a
 * failure in CI, which sets KAI_TEST_REQUIRE=gpg on Linux (docs/TESTING.md).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  KEYS_DIR,
  findGpg,
  gpgPathStyle,
  parseTrustedFingerprints,
  parseVerifyStatus,
  verifyDetachedSignature,
} from "../../scripts/verify-node-signature.mjs";
import { skipWithout } from "./helpers/testTiers";

const FIXTURES = path.join(__dirname, "fixtures", "node-signature");
const RELEASE = path.join(__dirname, "fixtures", "node-release");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name));

const hasGpg = (() => {
  try {
    findGpg();
    return true;
  } catch {
    return false;
  }
})();

describe("parseVerifyStatus", () => {
  const VALID =
    "[GNUPG:] NEWSIG\n" +
    "[GNUPG:] GOODSIG 20B1A390B168D356 Antoine du Hamel <a@example>\n" +
    "[GNUPG:] VALIDSIG 1111111111111111111111111111111111111111 2026-11-11 1794415202 0 4 0 22 8 00 5BE8A3F6C8A5C01D106C0AD820B1A390B168D356\n";

  it("accepts GOODSIG + VALIDSIG and reports the PRIMARY fingerprint (not the subkey)", () => {
    expect(parseVerifyStatus(VALID)).toEqual({
      ok: true,
      signer: "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356",
      problems: [],
    });
  });

  it.each([
    ["BADSIG", "[GNUPG:] NEWSIG\n[GNUPG:] BADSIG 20B1A390B168D356 X\n", /does not match/],
    [
      "unknown key",
      "[GNUPG:] NEWSIG\n[GNUPG:] ERRSIG 0EEFC6B406123E44 22 8 00 1794415202 9 -\n[GNUPG:] NO_PUBKEY 0EEFC6B406123E44\n",
      /not trusted here.*NO_PUBKEY/,
    ],
    ["expired key", `${VALID}[GNUPG:] EXPKEYSIG 20B1A390B168D356 X\n`, /signing key has expired/],
    ["revoked key", `${VALID}[GNUPG:] REVKEYSIG 20B1A390B168D356 X\n`, /revoked/],
    ["expired signature", `${VALID}[GNUPG:] EXPSIG 20B1A390B168D356 X\n`, /signature has expired/],
    ["no signature", "[GNUPG:] NODATA 1\n", /no signature found/],
    ["nothing at all", "", /no good signature/],
    ["two signatures", `${VALID}${VALID}`, /expected one signature, found 2/],
    [
      "GOODSIG without VALIDSIG",
      "[GNUPG:] NEWSIG\n[GNUPG:] GOODSIG 20B1A390B168D356 X\n",
      /no signer fingerprint/,
    ],
  ])("rejects %s", (_name, status, problem) => {
    const result = parseVerifyStatus(status);
    expect(result.ok).toBe(false);
    expect(result.problems.join("; ")).toMatch(problem);
  });
});

describe("parseTrustedFingerprints", () => {
  it("reads fingerprints and names, ignoring comments and blank lines", () => {
    expect(
      parseTrustedFingerprints(
        "# comment\n\n5BE8A3F6C8A5C01D106C0AD820B1A390B168D356  Antoine du Hamel\r\n" +
          "DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7 Juan José Arboleda # trailing\n"
      )
    ).toEqual([
      { fingerprint: "5BE8A3F6C8A5C01D106C0AD820B1A390B168D356", name: "Antoine du Hamel" },
      { fingerprint: "DD792F5973C6DE52C432CBDAC77ABFA00DDBF2B7", name: "Juan José Arboleda" },
    ]);
  });

  it("refuses a malformed line or an empty list (a typo must not mean 'trust nothing checked')", () => {
    expect(() => parseTrustedFingerprints("20B1A390B168D356  short key id\n")).toThrow(
      /not a fingerprint/
    );
    expect(() =>
      parseTrustedFingerprints("5be8a3f6c8a5c01d106c0ad820b1a390b168d356 lower\n")
    ).toThrow(/not a fingerprint/);
    expect(() => parseTrustedFingerprints("# nothing\n")).toThrow(/lists no key/);
  });

  it("the committed list matches the committed key files, one file per fingerprint", () => {
    const listed = parseTrustedFingerprints(
      fs.readFileSync(path.join(KEYS_DIR, "trusted-fingerprints.txt"), "utf8")
    ).map((t) => t.fingerprint);
    const files = fs
      .readdirSync(KEYS_DIR)
      .filter((f) => f.endsWith(".asc"))
      .map((f) => f.replace(/\.asc$/, ""));
    expect([...files].sort()).toEqual([...listed].sort());
    expect(listed.length).toBeGreaterThan(0);
  });
});

describe("findGpg", () => {
  it("fails closed with an install hint when no gpg runs", () => {
    const run = () => ({ status: null, stdout: "" });
    expect(() => findGpg({ env: {}, platform: "linux", run: run as never })).toThrow(
      /gpg \(GnuPG\) is required.*Install GnuPG/
    );
  });

  it("falls back to Git for Windows' gpg on Windows", () => {
    const tried: string[] = [];
    const run = (cmd: string) => {
      tried.push(cmd);
      return cmd.endsWith(path.join("Git", "usr", "bin", "gpg.exe"))
        ? { status: 0, stdout: "gpg (GnuPG) 2.2.41" }
        : { status: null, stdout: "" };
    };
    const found = findGpg({
      env: { ProgramFiles: "C:\\PF" },
      platform: "win32",
      run: run as never,
    });
    expect(found).toBe(path.join("C:\\PF", "Git", "usr", "bin", "gpg.exe"));
    expect(tried[0]).toBe("gpg");
  });
});

describe("gpgPathStyle", () => {
  const version = (home: string) => () => ({
    status: 0,
    stdout: `gpg (GnuPG) 2.4.8\nHome: ${home}\n`,
  });
  const style = (platform: string, home: string) =>
    gpgPathStyle("gpg", { platform, run: version(home) as never });

  it("gives Git for Windows' gpg (an MSYS program) POSIX paths", () => {
    const toGpgPath = style("win32", "/c/Users/me/.gnupg");
    expect(toGpgPath("C:\\Users\\RUNNER~1\\Temp\\home")).toBe("/c/Users/RUNNER~1/Temp/home");
    expect(toGpgPath("D:\\a\\kai\\key.asc")).toBe("/d/a/kai/key.asc");
  });

  it("leaves paths alone for a native Windows gpg and on other systems", () => {
    expect(style("win32", "C:\\Users\\me\\gnupg")("C:\\t\\home")).toBe("C:\\t\\home");
    expect(style("linux", "/home/me/.gnupg")("/tmp/a\\b")).toBe("/tmp/a\\b");
  });
});

describe.skipIf(skipWithout("gpg", hasGpg, "gpg (GnuPG) is not on PATH"))(
  "verifyDetachedSignature with the real gpg",
  () => {
    const data = fixture("SHASUMS256.txt");
    const trusted = path.join(FIXTURES, "trusted");

    it("accepts a signature by a trusted key and names the signer", () => {
      expect(
        verifyDetachedSignature({
          data,
          signature: fixture("SHASUMS256.txt.sig"),
          keysDir: trusted,
        })
      ).toEqual({
        signer: "04019B57F94BAE408B42BA1E8B5F22B6FB82A37B",
        name: "Kai Test Release Key",
      });
    });

    it("rejects a modified file", () => {
      const tampered = Buffer.from(data);
      tampered[0] = tampered[0] === 0x30 ? 0x31 : 0x30;
      expect(() =>
        verifyDetachedSignature({
          data: tampered,
          signature: fixture("SHASUMS256.txt.sig"),
          keysDir: trusted,
        })
      ).toThrow(/does not match the file \(BADSIG\)/);
    });

    it("rejects a signature by a key that is not trusted", () => {
      expect(() =>
        verifyDetachedSignature({
          data,
          signature: fixture("SHASUMS256.txt.untrusted.sig"),
          keysDir: trusted,
        })
      ).toThrow(/not trusted here.*NO_PUBKEY/);
    });

    it("rejects a signature by an expired key", () => {
      expect(() =>
        verifyDetachedSignature({
          data,
          signature: fixture("SHASUMS256.txt.expired.sig"),
          keysDir: path.join(FIXTURES, "expired"),
        })
      ).toThrow(/signing key has expired/);
    });

    it("rejects a missing, empty or garbage signature", () => {
      expect(() =>
        verifyDetachedSignature({ data, signature: Buffer.alloc(0), keysDir: trusted })
      ).toThrow(/missing or empty/);
      expect(() =>
        verifyDetachedSignature({
          data,
          signature: Buffer.from("not a signature"),
          keysDir: trusted,
        })
      ).toThrow(/signature verification failed/);
    });

    it("refuses a key file that is not the key its fingerprint entry names (swapped key)", () => {
      // swapped/ lists the trusted key's fingerprint, but its .asc is the untrusted key: a
      // signature by that untrusted key must not become acceptable this way.
      expect(() =>
        verifyDetachedSignature({
          data,
          signature: fixture("SHASUMS256.txt.untrusted.sig"),
          keysDir: path.join(FIXTURES, "swapped"),
        })
      ).toThrow(
        /do not match trusted-fingerprints\.txt; keys not listed: 11EA11AA.*listed keys with no key file: 04019B57/
      );
    });

    it("refuses an extra, unlisted key file next to the trusted ones", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kai-gpg-keys-"));
      try {
        for (const f of fs.readdirSync(trusted))
          fs.copyFileSync(path.join(trusted, f), path.join(dir, f));
        fs.copyFileSync(
          path.join(FIXTURES, "expired", "2CD3C5197BB5CEEF00279CBD0EEFC6B406123E44.asc"),
          path.join(dir, "extra.asc")
        );
        expect(() =>
          verifyDetachedSignature({ data, signature: fixture("SHASUMS256.txt.sig"), keysDir: dir })
        ).toThrow(/keys not listed: 2CD3C5197BB5CEEF00279CBD0EEFC6B406123E44/);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it("the committed Node.js release keys verify the real signed SHASUMS256.txt of the pinned release", () => {
      const pinned = fs
        .readFileSync(path.join(__dirname, "../../scripts/bundled-node-version.txt"), "utf8")
        .trim();
      const sums = path.join(RELEASE, `v${pinned}-SHASUMS256.txt`);
      // The fixture is the pinned release's: when the pin moves, refresh it (README in
      // scripts/node-release-keys/) so this keeps testing what ships.
      expect(fs.existsSync(sums), `no fixture for the pinned Node.js ${pinned} at ${sums}`).toBe(
        true
      );
      const result = verifyDetachedSignature({
        data: fs.readFileSync(sums),
        signature: fs.readFileSync(`${sums}.sig`),
      });
      expect(result.signer).toMatch(/^[0-9A-F]{40}$/);
      expect(fs.readFileSync(sums, "utf8")).toContain(`node-v${pinned}-linux-x64.tar.gz`);
    });

    it("leaves no keyring behind", () => {
      const before = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("kai-gpg-")).length;
      verifyDetachedSignature({ data, signature: fixture("SHASUMS256.txt.sig"), keysDir: trusted });
      const after = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("kai-gpg-")).length;
      expect(after).toBeLessThanOrEqual(before);
    });
  }
);

describe("fetch-node.mjs", () => {
  it("verifies the signature before trusting SHASUMS256.txt, with no way to skip it", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../scripts/fetch-node.mjs"), "utf8");
    const verify = source.indexOf("verifyDetachedSignature({ data: sumsBytes, signature })");
    const parse = source.indexOf('sumsBytes.toString("utf8")');
    const download = source.indexOf("await download(`${root}/${archive}`)");
    expect(verify).toBeGreaterThan(0);
    expect(verify).toBeLessThan(parse);
    expect(verify).toBeLessThan(download);
    expect(source).not.toMatch(/KAI_(SKIP|NO)_\w*(GPG|SIG)/i);
  });

  it("runs gpg only as an argument list (no shell)", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../scripts/verify-node-signature.mjs"),
      "utf8"
    );
    expect(source).not.toMatch(/shell:\s*true/);
    expect(source).not.toMatch(/\bexecSync\(/);
  });
});
