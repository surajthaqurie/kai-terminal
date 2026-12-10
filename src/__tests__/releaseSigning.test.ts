import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

/**
 * Release signing enforcement (KAI_REQUIRE_SIGNING, CI2-01, CI2-03), with mocked credentials only:
 *
 * - scripts/release/signing-preflight.mjs: when signing is required, which credential categories
 *   are missing or wrong, and that no secret value ever reaches the output;
 * - scripts/release/macos-package.sh: the exact signing / notarization / packaging order, run
 *   against recording stand-ins for codesign, security, xcrun, hdiutil, ditto and spctl (the real
 *   tools run on the macOS release runners);
 * - scripts/release/windows-sign.ps1: the requirement and missing-certificate paths.
 *
 * Every certificate, password and key here is a throwaway made for the test.
 */
const repo = resolve(__dirname, "../..");
const preflight = join(repo, "scripts/release/signing-preflight.mjs");
const macosPackage = join(repo, "scripts/release/macos-package.sh");
const windowsSign = join(repo, "scripts/release/windows-sign.ps1");
const embeddedPublicKey = readFileSync(
  join(repo, "src-tauri/update-public-key.hex"),
  "utf8"
).trim();

const work = mkdtempSync(join(tmpdir(), "kai-release-signing-test-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** No signing secret and no requirement, whatever the machine running the tests has set. */
/** Signing required: by the flag, and by a release tag even with the flag set to 0. */
const REQUIRED_ENVS: Record<string, string>[] = [
  { KAI_REQUIRE_SIGNING: "1" },
  { GITHUB_REF: "refs/tags/v9.9.9", KAI_REQUIRE_SIGNING: "0" },
];

const CLEAN: Record<string, string> = {
  GITHUB_REF: "",
  KAI_REQUIRE_SIGNING: "",
  GITHUB_OUTPUT: "",
  GITHUB_STEP_SUMMARY: "",
  GITHUB_ENV: "",
  WINDOWS_CERTIFICATE: "",
  WINDOWS_CERTIFICATE_PASSWORD: "",
  APPLE_CERTIFICATE: "",
  APPLE_CERTIFICATE_PASSWORD: "",
  APPLE_SIGNING_IDENTITY: "",
  APPLE_ID: "",
  APPLE_PASSWORD: "",
  APPLE_TEAM_ID: "",
  UPDATE_SIGNING_KEY: "",
};

// ---------------------------------------------------------------------------------------------
// Throwaway credentials
// ---------------------------------------------------------------------------------------------

function findBash(): string | null {
  if (process.platform === "win32") {
    const git = "C:\\Program Files\\Git\\bin\\bash.exe";
    return existsSync(git) ? git : null;
  }
  return "bash";
}
const bash = findBash();
const posix = (p: string) =>
  process.platform === "win32"
    ? p.replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\\/g, "/")
    : p;
const sh = (cmd: string, env: Record<string, string> = {}) =>
  spawnSync(bash!, ["-c", cmd], {
    encoding: "utf8",
    env: { ...process.env, ...CLEAN, MSYS_NO_PATHCONV: "1", ...env },
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });

/** A self-signed certificate in a password-protected PKCS#12, base64 (as the secrets hold it). */
function makePkcs12(password: string): string | null {
  if (!bash) return null;
  const dir = join(work, `p12-${password.length}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const r = sh(
    `cd '${posix(dir)}' && openssl req -x509 -newkey rsa:2048 -nodes -keyout k.pem -out c.pem -days 1 -subj "/CN=Kai Test Signing" 2>/dev/null && ` +
      `openssl pkcs12 -export -inkey k.pem -in c.pem -out c.p12 -passout 'pass:${password}' 2>/dev/null`
  );
  if (r.status !== 0) return null;
  return readFileSync(join(dir, "c.p12")).toString("base64");
}
const P12_PASSWORD = "test-only-p12-password";
const p12 = makePkcs12(P12_PASSWORD);

function ed25519Pem(): { pem: string; publicHex: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicHex: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
  };
}

const APPLE_GOOD = {
  APPLE_CERTIFICATE: p12 ?? "",
  APPLE_CERTIFICATE_PASSWORD: P12_PASSWORD,
  APPLE_SIGNING_IDENTITY: "Developer ID Application: Kai Test (TEAMID1234)",
  APPLE_ID: "release@example.test",
  APPLE_PASSWORD: "test-only-app-specific-password",
  APPLE_TEAM_ID: "TEAMID1234",
};

// ---------------------------------------------------------------------------------------------
// signing-preflight.mjs
// ---------------------------------------------------------------------------------------------

function runPreflight(env: Record<string, string>, args: string[] = [], publicKeyFile?: string) {
  const extra = publicKeyFile ? ["--public-key", publicKeyFile] : [];
  return spawnSync(process.execPath, [preflight, ...args, ...extra], {
    encoding: "utf8",
    env: { ...process.env, ...CLEAN, ...env },
    timeout: 30_000,
  });
}

describe("signing preflight (KAI_REQUIRE_SIGNING)", () => {
  it("a development build without credentials passes with warnings and is not required", () => {
    const r = runPreflight({});
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("Signing not required");
    expect(r.stdout).toContain("::warning::Windows Authenticode signing: not configured");
    expect(r.stdout).toContain("::warning::In-app updater signing: not configured");
  });

  it("a release tag requires every credential category and names exactly what is missing", () => {
    const r = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Signing REQUIRED: refs/tags/v9.9.9 is a release tag");
    for (const line of [
      "Windows Authenticode signing: required for this build, but not configured; missing WINDOWS_CERTIFICATE, WINDOWS_CERTIFICATE_PASSWORD",
      "macOS Developer ID signing: required for this build, but not configured; missing APPLE_CERTIFICATE, APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY",
      "macOS notarization: required for this build, but not configured; missing APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID",
      "In-app updater signing: required for this build, but not configured; missing UPDATE_SIGNING_KEY",
    ]) {
      expect(r.stdout).toContain(`::error::${line}`);
    }
  });

  it("on a release tag the requirement cannot be switched off", () => {
    const r = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", KAI_REQUIRE_SIGNING: "0" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Signing REQUIRED");
  });

  it("KAI_REQUIRE_SIGNING=1 requires signing on a branch (a manual run testing the production path)", () => {
    const r = runPreflight({ GITHUB_REF: "refs/heads/main", KAI_REQUIRE_SIGNING: "1" }, [
      "--scope",
      "updater",
    ]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Signing REQUIRED: KAI_REQUIRE_SIGNING is set");
    expect(r.stdout).toContain("missing UPDATE_SIGNING_KEY");
  });

  it("a half-configured category fails even when signing is not required", () => {
    const r = runPreflight({ WINDOWS_CERTIFICATE: "AAAA" }, ["--scope", "windows"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("only partly configured; missing WINDOWS_CERTIFICATE_PASSWORD");
  });

  it("writes the decision for later jobs and a summary table", () => {
    const out = join(work, "github-output");
    const summary = join(work, "step-summary");
    const r = runPreflight({
      GITHUB_REF: "refs/tags/v9.9.9",
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: summary,
    });
    expect(r.status).toBe(1);
    expect(readFileSync(out, "utf8")).toContain("require_signing=true");
    expect(readFileSync(summary, "utf8")).toContain(
      "| In-app updater signing | missing | UPDATE_SIGNING_KEY |"
    );
  });

  describe("updater key (UPDATE_SIGNING_KEY)", () => {
    it("a key whose public half is compiled into the app passes", () => {
      const k = ed25519Pem();
      const keyFile = join(work, "pub-match.hex");
      writeFileSync(keyFile, k.publicHex);
      const r = runPreflight(
        { GITHUB_REF: "refs/tags/v9.9.9", UPDATE_SIGNING_KEY: k.pem },
        ["--scope", "updater"],
        keyFile
      );
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("complete");
    });

    it("a key that does not match the app's public key fails, naming public halves only", () => {
      const k = ed25519Pem();
      const r = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", UPDATE_SIGNING_KEY: k.pem }, [
        "--scope",
        "updater",
      ]);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("does not match src-tauri/update-public-key.hex");
      expect(r.stdout).toContain(k.publicHex);
      expect(r.stdout).toContain(embeddedPublicKey);
      expect(r.stdout).not.toContain("PRIVATE KEY");
      expect(r.stdout).not.toContain(k.pem.split("\n")[1]);
    });

    it("a passphrase-protected, OpenSSH, one-line or non-Ed25519 key is refused before any build", () => {
      const { privateKey: rsa } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const k = ed25519Pem();
      for (const [name, value, message] of [
        [
          "encrypted",
          "-----BEGIN ENCRYPTED PRIVATE KEY-----\nAAAA\n-----END ENCRYPTED PRIVATE KEY-----\n",
          "passphrase-protected",
        ],
        [
          "openssh",
          "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n",
          "OpenSSH key",
        ],
        ["one line", k.pem.replace(/\n/g, " "), "lost its line breaks"],
        ["rsa", rsa.export({ format: "pem", type: "pkcs8" }).toString(), "not an Ed25519 key"],
      ] as const) {
        const r = runPreflight({ UPDATE_SIGNING_KEY: value }, ["--scope", "updater"]);
        expect(r.status, name).toBe(1);
        expect(r.stdout, name).toContain(message);
      }
    });
  });

  describe("certificates and Apple account", () => {
    it("Windows: a certificate that is not base64 is refused", () => {
      const r = runPreflight(
        { WINDOWS_CERTIFICATE: "not base64 at all!", WINDOWS_CERTIFICATE_PASSWORD: "x" },
        ["--scope", "windows"]
      );
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("WINDOWS_CERTIFICATE is not base64");
    });

    it.skipIf(!p12)(
      "Windows: the right password opens the certificate; a wrong one is refused",
      () => {
        const ok = runPreflight(
          { WINDOWS_CERTIFICATE: p12!, WINDOWS_CERTIFICATE_PASSWORD: P12_PASSWORD },
          ["--scope", "windows"]
        );
        expect(ok.status, ok.stdout).toBe(0);
        const bad = runPreflight(
          { WINDOWS_CERTIFICATE: p12!, WINDOWS_CERTIFICATE_PASSWORD: "wrong-password" },
          ["--scope", "windows"]
        );
        expect(bad.status).toBe(1);
        expect(bad.stdout).toContain(
          "WINDOWS_CERTIFICATE_PASSWORD does not open WINDOWS_CERTIFICATE (wrong password)"
        );
      }
    );

    it.skipIf(!p12)("macOS: a complete, consistent Developer ID setup passes", () => {
      const r = runPreflight(APPLE_GOOD, ["--scope", "macos"]);
      expect(r.status, r.stdout).toBe(0);
    });

    it.skipIf(!p12)(
      "macOS: a non-Developer-ID identity, a malformed team ID or a mismatched team is refused",
      () => {
        for (const [name, env, message] of [
          [
            "development identity",
            { APPLE_SIGNING_IDENTITY: "Apple Development: Kai Test (TEAMID1234)" },
            "Developer ID Application",
          ],
          ["short team id", { APPLE_TEAM_ID: "ABC" }, "10-character Apple team ID"],
          [
            "other team",
            { APPLE_TEAM_ID: "OTHERTEAM1" },
            "is not the team in APPLE_SIGNING_IDENTITY",
          ],
          ["apple id", { APPLE_ID: "not-an-email" }, "e-mail address"],
        ] as const) {
          const r = runPreflight({ ...APPLE_GOOD, ...env }, ["--scope", "macos"]);
          expect(r.status, name).toBe(1);
          expect(r.stdout, name).toContain(message);
        }
      }
    );
  });

  it("never prints a secret's value, whatever happens", () => {
    const k = ed25519Pem();
    const secrets = {
      WINDOWS_CERTIFICATE: p12 ?? "QUFBQUFBQUFBQUFB",
      WINDOWS_CERTIFICATE_PASSWORD: "wrong-windows-password-value",
      ...APPLE_GOOD,
      APPLE_CERTIFICATE_PASSWORD: "wrong-apple-password-value",
      UPDATE_SIGNING_KEY: k.pem,
    };
    const r = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", ...secrets });
    const output = r.stdout + r.stderr;
    expect(r.status).toBe(1); // wrong passwords, unmatched key
    for (const [name, value] of Object.entries(secrets)) {
      if (name === "APPLE_SIGNING_IDENTITY" || name === "APPLE_TEAM_ID" || name === "APPLE_ID")
        continue; // not secret
      for (const piece of value
        .split("\n")
        .filter((l) => l.length > 12 && !l.startsWith("-----"))) {
        expect(output, name).not.toContain(piece);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// macos-package.sh, against recording stand-ins for Apple's tools
// ---------------------------------------------------------------------------------------------

/**
 * Stand-ins that append "<tool> <args>" to calls.log and behave like the real tool for what the
 * script reads back. NOTARY_STATUS sets what the notary service answers.
 */
const STANDINS: Record<string, string> = {
  security: `case "$1" in
  list-keychains) [ "$2" = "-d" ] && [ "$4" != "-s" ] && [ "$3" != "-s" ] && echo '    "/Users/runner/Library/Keychains/login.keychain-db"' ;;
  find-identity) echo '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Kai Test (TEAMID1234)"'; echo '     1 valid identities found' ;;
esac`,
  codesign: `case " $* " in
  *" -dv "*) echo "Identifier=com.kai.terminal" >&2; echo "CodeDirectory v=20500 size=1 flags=0x10000(runtime) hashes=1+7 location=embedded" >&2; echo "TeamIdentifier=TEAMID1234" >&2 ;;
  *" --entitlements - "*) echo "[Dict] [Key] com.apple.security.cs.allow-jit [Value] [Bool] true" ;;
esac`,
  xcrun: `case "$2" in
  submit) echo "{\\"id\\":\\"0000-test\\",\\"status\\":\\"\${NOTARY_STATUS:-Accepted}\\",\\"message\\":\\"done\\"}" ;;
  log) echo '{"issues":[{"message":"The binary is not signed."}]}' ;;
esac`,
  hdiutil: `case "$1" in
  create) out="\${@: -1}"; : > "$out" ;;
  attach) for a; do [ "$prev" = "-mountpoint" ] && mp="$a"; prev="$a"; done; mkdir -p "$mp/kai.app/Contents/MacOS"; printf '#!/bin/sh\\n' > "$mp/kai.app/Contents/MacOS/kai"; chmod +x "$mp/kai.app/Contents/MacOS/kai" ;;
esac`,
  ditto: `if [ "$1" = "-c" ]; then : > "\${@: -1}"; else cp -R "$1" "$2"; fi`,
  spctl: `echo "accepted"; echo "source=Notarized Developer ID"`,
  shasum: `echo "0000  $3"`,
};

function standinBin(): string {
  const bin = join(work, `standins-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(bin, { recursive: true });
  for (const [tool, body] of Object.entries(STANDINS)) {
    const file = join(bin, tool);
    writeFileSync(
      file,
      `#!/usr/bin/env bash\necho "${tool} $*" >> "$CALLS_LOG"\n${body}\nexit 0\n`
    );
    chmodSync(file, 0o755);
  }
  return bin;
}

/** A minimal .app: a main executable and the bundled Node.js, both Mach-O by their magic. */
function fakeApp(dir: string): string {
  const app = join(dir, "kai.app");
  const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1, 0, 0, 0, 0]);
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents", "Resources", "resources", "node"), { recursive: true });
  writeFileSync(join(app, "Contents", "MacOS", "kai"), macho);
  writeFileSync(join(app, "Contents", "Resources", "resources", "node", "node"), macho);
  writeFileSync(join(app, "Contents", "Resources", "icon.icns"), "not code");
  writeFileSync(join(app, "Contents", "Info.plist"), "<plist/>");
  return app;
}

function runMacosPackage(env: Record<string, string>) {
  const dir = mkdtempSync(join(work, "macos-"));
  const app = fakeApp(dir);
  const out = join(dir, "out");
  const calls = join(dir, "calls.log");
  writeFileSync(calls, "");
  const bin = standinBin();
  const r = spawnSync(
    bash!,
    ["-c", `bash '${posix(macosPackage)}' '${posix(app)}' '${posix(out)}' 9.9.9 aarch64`],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        ...CLEAN,
        ...env,
        MSYS_NO_PATHCONV: "1",
        // Git Bash on Windows: let `ln -s /Applications` link to a folder this host lacks.
        MSYS: "winsymlinks:sys",
        CALLS_LOG: posix(calls),
        RUNNER_TEMP: posix(dir),
        PATH: `${posix(bin)}:${process.platform === "win32" ? "/usr/bin:/bin" : process.env.PATH}`,
      },
      timeout: 60_000,
    }
  );
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const at = (re: RegExp) => log.findIndex((l) => re.test(l));
  return { ...r, log, at, out, dir };
}

describe.skipIf(!bash)("macOS signing and notarization order (macos-package.sh)", () => {
  it("signs inside-out, notarizes and staples the app, then builds, signs and notarizes the DMG FROM it", () => {
    const r = runMacosPackage({
      ...APPLE_GOOD,
      APPLE_CERTIFICATE: p12 ?? Buffer.from("0").toString("base64"),
      KAI_REQUIRE_SIGNING: "1",
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const { at, log } = r;
    const order = [
      at(/^security create-keychain /),
      at(/^security import .*certificate\.p12/),
      at(/^security set-key-partition-list /),
      at(/^security find-identity /),
      at(
        /^codesign .*--options runtime .*--entitlements .*node\.entitlements .*resources\/node\/node$/
      ),
      at(/^codesign .*--options runtime .*kai\.app$/),
      at(/^codesign --verify --deep --strict .*kai\.app$/),
      at(/^xcrun notarytool submit .*app-for-notary\.zip/),
      at(/^xcrun stapler staple .*kai\.app$/),
      at(/^hdiutil create /),
      at(/^codesign .*--timestamp .*kai_9\.9\.9_aarch64\.dmg$/),
      at(/^xcrun notarytool submit .*kai_9\.9\.9_aarch64\.dmg/),
      at(/^xcrun stapler staple .*\.dmg$/),
      at(/^spctl --assess --type execute /),
      at(/^spctl --assess --type open .*\.dmg$/),
      at(/^security delete-keychain /),
    ];
    expect(
      order.every((i) => i >= 0),
      log.join("\n")
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The app itself carries no entitlements; only Node.js has the JIT ones. Everything is
    // hardened and timestamped.
    const appSign = log.find((l) => /^codesign .*--sign .*kai\.app$/.test(l))!;
    expect(appSign).not.toContain("--entitlements");
    for (const l of log.filter((l) => /^codesign .*--sign /.test(l)))
      expect(l).toContain("--timestamp");
    // A file that is not Mach-O (the icon) is not signed on its own.
    expect(log.some((l) => l.includes("icon.icns"))).toBe(false);
    expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(true);
    expect(r.stdout).toContain("SIGNED AND NOTARIZED");
  });

  it("never prints the certificate, its password or the Apple password, and deletes the decoded certificate", () => {
    const r = runMacosPackage({
      ...APPLE_GOOD,
      APPLE_CERTIFICATE: p12 ?? "QUFBQQ==",
      KAI_REQUIRE_SIGNING: "1",
    });
    const output = r.stdout + r.stderr;
    for (const value of [
      APPLE_GOOD.APPLE_CERTIFICATE_PASSWORD,
      APPLE_GOOD.APPLE_PASSWORD,
      (p12 ?? "QUFBQQ==").slice(0, 40),
    ]) {
      expect(output).not.toContain(value);
    }
    expect(existsSync(r.dir) && readFileSync(join(r.dir, "calls.log"), "utf8")).toBeTruthy();
    expect(
      spawnSync(bash!, ["-c", `find '${posix(r.dir)}' -name certificate.p12`], { encoding: "utf8" })
        .stdout
    ).toBe("");
  });

  it("when signing is required, missing credentials fail before anything is signed or built", () => {
    for (const env of REQUIRED_ENVS) {
      const r = runMacosPackage(env);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain("signing and notarization are required for this build");
      expect(r.stderr).toContain(
        "APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID"
      );
      expect(r.log.filter((l) => /^(codesign|security|xcrun|hdiutil)/.test(l))).toEqual([]);
      expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(false);
    }
  });

  it("a development build without credentials makes an UNSIGNED disk image and calls no signing tool", () => {
    const r = runMacosPackage({});
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout + r.stderr).toContain("UNSIGNED");
    expect(r.log.filter((l) => /^(codesign|security|xcrun|spctl)/.test(l))).toEqual([]);
    expect(r.at(/^hdiutil create /)).toBeGreaterThanOrEqual(0);
    expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(true);
  });

  it("partly configured credentials fail even for a development build", () => {
    const r = runMacosPackage({ APPLE_CERTIFICATE: "QUFBQQ==", APPLE_TEAM_ID: "TEAMID1234" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("only partly configured");
  });

  it("a rejected notarization stops the build, prints Apple's log and still removes the keychain", () => {
    const r = runMacosPackage({
      ...APPLE_GOOD,
      APPLE_CERTIFICATE: p12 ?? "QUFBQQ==",
      KAI_REQUIRE_SIGNING: "1",
      NOTARY_STATUS: "Invalid",
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("notarization of the app ended 'Invalid'");
    expect(r.stdout).toContain("The binary is not signed.");
    expect(r.at(/^xcrun notarytool log 0000-test/)).toBeGreaterThan(-1);
    expect(r.at(/^hdiutil create /)).toBe(-1); // no disk image from an un-notarized app
    expect(r.at(/^security delete-keychain /)).toBeGreaterThan(-1);
  });
});

// ---------------------------------------------------------------------------------------------
// windows-sign.ps1 (requirement and missing-certificate paths; signing itself needs signtool)
// ---------------------------------------------------------------------------------------------

function findPowerShell(): string | null {
  for (const exe of process.platform === "win32" ? ["pwsh.exe", "powershell.exe"] : ["pwsh"]) {
    if (spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], { timeout: 30_000 }).status === 0)
      return exe;
  }
  return null;
}
const powershell = findPowerShell();

function runWindowsSign(args: string[], env: Record<string, string>) {
  const githubEnv = join(work, `github-env-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  writeFileSync(githubEnv, "");
  const r = spawnSync(
    powershell!,
    ["-NoProfile", "-NonInteractive", "-File", windowsSign, ...args],
    {
      encoding: "utf8",
      env: { ...process.env, ...CLEAN, GITHUB_ENV: githubEnv, RUNNER_TEMP: work, ...env },
      timeout: 60_000,
    }
  );
  return { ...r, githubEnv: readFileSync(githubEnv, "utf8") };
}

describe.skipIf(!powershell)("Windows signing requirement (windows-sign.ps1)", () => {
  it("a development build without a certificate builds unsigned, with a warning", () => {
    const r = runWindowsSign(["-Prepare"], {});
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("building UNSIGNED installers");
    expect(r.githubEnv).toContain("KAI_WINDOWS_SIGNING=0");
  });

  it("when signing is required (flag or release tag), a missing certificate fails, naming the secrets", () => {
    for (const env of REQUIRED_ENVS) {
      const r = runWindowsSign(["-Prepare"], env);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("signing is required for this build");
      expect(r.stdout).toContain("WINDOWS_CERTIFICATE, WINDOWS_CERTIFICATE_PASSWORD");
      expect(r.githubEnv).not.toContain("KAI_WINDOWS_SIGNING=1");
    }
  });

  it("a certificate without its password fails even for a development build", () => {
    const r = runWindowsSign(["-Prepare"], { WINDOWS_CERTIFICATE: "QUFBQQ==" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("only partly configured");
    expect(r.stdout).toContain("WINDOWS_CERTIFICATE_PASSWORD");
    expect(r.stdout).not.toContain("QUFBQQ==");
  });

  it("the post-build check refuses a required build that did not sign", () => {
    const r = runWindowsSign(["-Verify", work], { GITHUB_REF: "refs/tags/v9.9.9" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Windows signing is required, but this build did not sign");
  });
});
