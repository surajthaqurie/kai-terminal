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
 * - scripts/release/windows-sign.ps1: the requirement, both signing modes (pfx and Azure Trusted
 *   Signing), the missing / partial / conflicting configuration paths, and the signer pin;
 * - scripts/release/smoke-windows.ps1: the signer pin of the installer smoke test.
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

/** A release tag while no platform certificate exists yet (release.yml sets the flag). */
const UNSIGNED_TAG = { GITHUB_REF: "refs/tags/v9.9.9", KAI_ALLOW_UNSIGNED_INSTALLERS: "1" };

const CLEAN: Record<string, string> = {
  GITHUB_REF: "",
  KAI_REQUIRE_SIGNING: "",
  KAI_ALLOW_UNSIGNED_INSTALLERS: "",
  GITHUB_OUTPUT: "",
  GITHUB_STEP_SUMMARY: "",
  GITHUB_ENV: "",
  WINDOWS_SIGNING_MODE: "",
  WINDOWS_CERTIFICATE: "",
  WINDOWS_CERTIFICATE_PASSWORD: "",
  WINDOWS_SIGNER_THUMBPRINT: "",
  WINDOWS_SIGNER_SUBJECT: "",
  AZURE_SIGNING_TENANT_ID: "",
  AZURE_SIGNING_CLIENT_ID: "",
  AZURE_SIGNING_CLIENT_SECRET: "",
  AZURE_SIGNING_ENDPOINT: "",
  AZURE_SIGNING_ACCOUNT: "",
  AZURE_SIGNING_PROFILE: "",
  KAI_WINDOWS_SIGNING: "",
  KAI_WINDOWS_SIGNING_MODE: "",
  KAI_WINDOWS_SIGNER_THUMBPRINT: "",
  KAI_WINDOWS_SIGNER_SUBJECT: "",
  KAI_TRUSTED_SIGNING_DLIB: "",
  APPLE_API_KEY: "",
  APPLE_API_KEY_ID: "",
  APPLE_API_ISSUER: "",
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

/**
 * A self-signed certificate in a password-protected PKCS#12, base64 (as the secrets hold it), its
 * file and its SHA-1 thumbprint (what WINDOWS_SIGNER_THUMBPRINT pins).
 */
function makePkcs12(password: string): { b64: string; file: string; thumbprint: string } | null {
  if (!bash) return null;
  const dir = join(work, `p12-${password.length}-${Date.now()}`);
  mkdirSync(dir, { recursive: true });
  const r = sh(
    `cd '${posix(dir)}' && openssl req -x509 -newkey rsa:2048 -nodes -keyout k.pem -out c.pem -days 1 -subj "/CN=Kai Test Signing" 2>/dev/null && ` +
      `openssl pkcs12 -export -inkey k.pem -in c.pem -out c.p12 -passout 'pass:${password}' 2>/dev/null && ` +
      `openssl x509 -in c.pem -noout -fingerprint -sha1`
  );
  if (r.status !== 0) return null;
  const thumbprint = (/=([0-9A-F:]+)/i.exec(r.stdout)?.[1] ?? "").replace(/:/g, "").toUpperCase();
  const file = join(dir, "c.p12");
  return { b64: readFileSync(file).toString("base64"), file, thumbprint };
}
const P12_PASSWORD = "test-only-p12-password";
const pfx = makePkcs12(P12_PASSWORD);
const p12 = pfx?.b64 ?? null;
/** A thumbprint no test certificate has. */
const OTHER_THUMBPRINT = "0123456789ABCDEF0123456789ABCDEF01234567";

const PFX_GOOD = {
  WINDOWS_CERTIFICATE: p12 ?? "",
  WINDOWS_CERTIFICATE_PASSWORD: P12_PASSWORD,
  WINDOWS_SIGNER_THUMBPRINT: pfx?.thumbprint ?? OTHER_THUMBPRINT,
};

/** Azure Trusted Signing settings: three secrets (an Entra app) and four public variables. */
const AZURE_GOOD = {
  AZURE_SIGNING_TENANT_ID: "11111111-2222-3333-4444-555555555555",
  AZURE_SIGNING_CLIENT_ID: "66666666-7777-8888-9999-000000000000",
  AZURE_SIGNING_CLIENT_SECRET: "test-only-azure-client-secret-value",
  AZURE_SIGNING_ENDPOINT: "https://eus.codesigning.azure.net",
  AZURE_SIGNING_ACCOUNT: "kai-signing",
  AZURE_SIGNING_PROFILE: "kai-public-trust",
  WINDOWS_SIGNER_SUBJECT: "CN=Kai Test Publisher, O=Kai Test Publisher, L=Somewhere, C=US",
};

function ed25519Pem(): { pem: string; publicHex: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    pem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicHex: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex"),
  };
}

/** Developer ID signing with Apple ID notarization (the fallback mode). */
const APPLE_GOOD = {
  APPLE_CERTIFICATE: p12 ?? "",
  APPLE_CERTIFICATE_PASSWORD: P12_PASSWORD,
  APPLE_SIGNING_IDENTITY: "Developer ID Application: Kai Test (TEAMID1234)",
  APPLE_ID: "release@example.test",
  APPLE_PASSWORD: "test-only-app-specific-password",
  APPLE_TEAM_ID: "TEAMID1234",
};

/** Developer ID signing with App Store Connect API key notarization (the preferred mode). */
const APPLE_API_GOOD = (() => {
  const { APPLE_ID: _id, APPLE_PASSWORD: _pw, ...signing } = APPLE_GOOD;
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    ...signing,
    APPLE_API_KEY: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    APPLE_API_KEY_ID: "ABCDE12345",
    APPLE_API_ISSUER: "12345678-90ab-cdef-1234-567890abcdef",
  };
})();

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
      "Windows Authenticode signing: required for this build, but not configured; missing pfx (WINDOWS_CERTIFICATE, WINDOWS_CERTIFICATE_PASSWORD, WINDOWS_SIGNER_THUMBPRINT) or azure-trusted-signing (AZURE_SIGNING_TENANT_ID, AZURE_SIGNING_CLIENT_ID, AZURE_SIGNING_CLIENT_SECRET, AZURE_SIGNING_ENDPOINT, AZURE_SIGNING_ACCOUNT, AZURE_SIGNING_PROFILE, WINDOWS_SIGNER_SUBJECT)",
      "macOS Developer ID signing: required for this build, but not configured; missing APPLE_CERTIFICATE, APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY",
      "macOS notarization: required for this build, but not configured; missing api-key (APPLE_API_KEY, APPLE_API_KEY_ID, APPLE_API_ISSUER, APPLE_TEAM_ID) or apple-id (APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID)",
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

  describe("KAI_ALLOW_UNSIGNED_INSTALLERS (no platform certificate yet)", () => {
    const run = (env: Record<string, string>, publicKeyFile?: string) => {
      const output = join(work, `output-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      writeFileSync(output, "");
      const r = runPreflight({ ...UNSIGNED_TAG, GITHUB_OUTPUT: output, ...env }, [], publicKeyFile);
      return { ...r, output: readFileSync(output, "utf8") };
    };
    const updater = () => {
      const k = ed25519Pem();
      const file = join(work, `allow-${Date.now()}-${Math.random().toString(16).slice(2)}.hex`);
      writeFileSync(file, k.publicHex);
      return { key: { UPDATE_SIGNING_KEY: k.pem }, file };
    };

    it("a tag with only the updater key passes, warns, and says neither platform is signed", () => {
      const u = updater();
      const r = run(u.key, u.file);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain("Signing REQUIRED");
      expect(r.stdout).toContain(
        "::warning::Windows Authenticode signing: not configured; KAI_ALLOW_UNSIGNED_INSTALLERS"
      );
      expect(r.stdout).toContain("::warning::macOS notarization: not configured; KAI_ALLOW");
      expect(r.output).toContain("require_signing=true\n");
      expect(r.output).toContain("require_windows_signature=false\n");
      expect(r.output).toContain("require_macos_signature=false\n");
    });

    it("never covers the updater key", () => {
      const r = run({});
      expect(r.status).toBe(1);
      expect(r.stdout.match(/::error::/g)).toHaveLength(1);
      expect(r.stdout).toContain(
        "::error::In-app updater signing: required for this build, but not configured; missing UPDATE_SIGNING_KEY"
      );
    });

    it("a partly configured platform still fails", () => {
      const u = updater();
      const windows = run({ ...u.key, WINDOWS_CERTIFICATE: "AAAA" }, u.file);
      expect(windows.status).toBe(1);
      expect(windows.stdout).toContain("Windows Authenticode signing (pfx): only partly");
      expect(windows.output).toContain("require_windows_signature=true\n");
      // A lone team ID, and a certificate with no notarization credentials at all.
      const { APPLE_ID: _id, APPLE_PASSWORD: _pw, APPLE_TEAM_ID: team, ...cert } = APPLE_GOOD;
      for (const env of [{ APPLE_TEAM_ID: team }, cert]) {
        const mac = run({ ...u.key, ...env }, u.file);
        expect(mac.status).toBe(1);
        expect(mac.stdout).toContain("::error::macOS notarization");
        expect(mac.output).toContain("require_macos_signature=true\n");
        expect(mac.output).toContain("require_windows_signature=false\n");
      }
    });

    it("a platform with its credentials must be signed again, without touching the flag", () => {
      const u = updater();
      const r = run({ ...u.key, ...AZURE_GOOD }, u.file);
      expect(r.status, r.stdout).toBe(0);
      expect(r.output).toContain("require_windows_signature=true\n");
      expect(r.output).toContain("require_macos_signature=false\n");
    });

    it("switched off, a tag requires both platforms (a manual require_signing run)", () => {
      const u = updater();
      const r = run({ ...u.key, KAI_ALLOW_UNSIGNED_INSTALLERS: "0" }, u.file);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("::error::Windows Authenticode signing: required");
      expect(r.stdout).toContain("::error::macOS Developer ID signing: required");
    });
  });

  it("a half-configured category fails even when signing is not required", () => {
    const r = runPreflight({ WINDOWS_CERTIFICATE: "AAAA" }, ["--scope", "windows"]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      "Windows Authenticode signing (pfx): only partly configured; missing WINDOWS_CERTIFICATE_PASSWORD, WINDOWS_SIGNER_THUMBPRINT"
    );
  });

  it("public variables alone (a signer pin, the mode) do not make a run without secrets partial", () => {
    // Variables are visible to every run; the secrets only to runs in the release environment.
    const r = runPreflight(
      {
        WINDOWS_SIGNING_MODE: "azure-trusted-signing",
        WINDOWS_SIGNER_SUBJECT: AZURE_GOOD.WINDOWS_SIGNER_SUBJECT,
        AZURE_SIGNING_ENDPOINT: AZURE_GOOD.AZURE_SIGNING_ENDPOINT,
      },
      ["--scope", "windows"]
    );
    expect(r.status, r.stdout).toBe(0);
    expect(r.stdout).toContain("::warning::Windows Authenticode signing: not configured");
    // ...but a tag still requires the whole selected mode.
    const tag = runPreflight(
      { GITHUB_REF: "refs/tags/v9.9.9", WINDOWS_SIGNING_MODE: "azure-trusted-signing" },
      ["--scope", "windows"]
    );
    expect(tag.status).toBe(1);
    expect(tag.stdout).toContain("missing AZURE_SIGNING_TENANT_ID, AZURE_SIGNING_CLIENT_ID");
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
      "| In-app updater signing | - | missing | UPDATE_SIGNING_KEY |"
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
        {
          WINDOWS_CERTIFICATE: "not base64 at all!",
          WINDOWS_CERTIFICATE_PASSWORD: "x",
          WINDOWS_SIGNER_THUMBPRINT: OTHER_THUMBPRINT,
        },
        ["--scope", "windows"]
      );
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("WINDOWS_CERTIFICATE is not base64");
    });

    it.skipIf(!p12)(
      "Windows: the right password opens the certificate; a wrong one is refused",
      () => {
        const ok = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", ...PFX_GOOD }, [
          "--scope",
          "windows",
        ]);
        expect(ok.status, ok.stdout).toBe(0);
        expect(ok.stdout).toContain("complete Windows Authenticode signing [pfx]");
        const bad = runPreflight({ ...PFX_GOOD, WINDOWS_CERTIFICATE_PASSWORD: "wrong-password" }, [
          "--scope",
          "windows",
        ]);
        expect(bad.status).toBe(1);
        expect(bad.stdout).toContain(
          "WINDOWS_CERTIFICATE_PASSWORD does not open WINDOWS_CERTIFICATE (wrong password)"
        );
      }
    );

    it("Windows: a malformed signer thumbprint is refused", () => {
      const r = runPreflight(
        { ...PFX_GOOD, WINDOWS_CERTIFICATE: p12 ?? "MAAA", WINDOWS_SIGNER_THUMBPRINT: "not-hex" },
        ["--scope", "windows"]
      );
      expect(r.status).toBe(1);
      expect(r.stdout).toContain(
        "WINDOWS_SIGNER_THUMBPRINT must be the certificate's SHA-1 thumbprint"
      );
    });

    it("Windows: a complete Azure Trusted Signing setup satisfies a release tag", () => {
      const r = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", ...AZURE_GOOD }, [
        "--scope",
        "windows",
      ]);
      expect(r.status, r.stdout).toBe(0);
      expect(r.stdout).toContain("complete Windows Authenticode signing [azure-trusted-signing]");
      // The explicit mode variable selects the same thing.
      const explicit = runPreflight(
        {
          GITHUB_REF: "refs/tags/v9.9.9",
          WINDOWS_SIGNING_MODE: "azure-trusted-signing",
          ...AZURE_GOOD,
        },
        ["--scope", "windows"]
      );
      expect(explicit.status, explicit.stdout).toBe(0);
    });

    it("Windows: malformed Azure settings are refused, naming each", () => {
      const r = runPreflight(
        {
          ...AZURE_GOOD,
          AZURE_SIGNING_TENANT_ID: "contoso",
          AZURE_SIGNING_ENDPOINT: "https://evil.example/",
          WINDOWS_SIGNER_SUBJECT: "Kai Test Publisher",
        },
        ["--scope", "windows"]
      );
      expect(r.status).toBe(1);
      expect(r.stdout).toContain("AZURE_SIGNING_TENANT_ID must be a GUID");
      expect(r.stdout).toContain("AZURE_SIGNING_ENDPOINT must be the account's regional endpoint");
      expect(r.stdout).toContain("WINDOWS_SIGNER_SUBJECT must be the certificate subject");
      expect(r.stdout).not.toContain(AZURE_GOOD.AZURE_SIGNING_CLIENT_SECRET);
    });

    it("Windows: credentials for both modes, an unknown mode, or another mode's leftovers fail", () => {
      const both = runPreflight({ ...PFX_GOOD, ...AZURE_GOOD }, ["--scope", "windows"]);
      expect(both.status).toBe(1);
      expect(both.stdout).toContain(
        "credentials for more than one mode are set (pfx, azure-trusted-signing); set WINDOWS_SIGNING_MODE"
      );
      const unknown = runPreflight({ WINDOWS_SIGNING_MODE: "hsm", ...AZURE_GOOD }, [
        "--scope",
        "windows",
      ]);
      expect(unknown.status).toBe(1);
      expect(unknown.stdout).toContain('WINDOWS_SIGNING_MODE is "hsm"');
      const leftover = runPreflight(
        {
          WINDOWS_SIGNING_MODE: "azure-trusted-signing",
          ...AZURE_GOOD,
          WINDOWS_SIGNER_THUMBPRINT: OTHER_THUMBPRINT,
        },
        ["--scope", "windows"]
      );
      expect(leftover.status).toBe(1);
      expect(leftover.stdout).toContain(
        "mode azure-trusted-signing is in use, but WINDOWS_SIGNER_THUMBPRINT (another mode's settings) is also set"
      );
    });

    it.skipIf(!p12)(
      "macOS: a complete, consistent Developer ID setup passes (either notarization mode)",
      () => {
        const r = runPreflight(APPLE_GOOD, ["--scope", "macos"]);
        expect(r.status, r.stdout).toBe(0);
        expect(r.stdout).toContain("complete macOS notarization [apple-id]");
        const api = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", ...APPLE_API_GOOD }, [
          "--scope",
          "macos",
        ]);
        expect(api.status, api.stdout).toBe(0);
        expect(api.stdout).toContain("complete macOS notarization [api-key]");
      }
    );

    it("macOS: a malformed API key or both notarization modes at once are refused", () => {
      const badKey = runPreflight(
        {
          ...APPLE_API_GOOD,
          APPLE_API_KEY: "not a key",
          APPLE_API_KEY_ID: "short",
          APPLE_API_ISSUER: "x",
        },
        ["--scope", "macos"]
      );
      expect(badKey.status).toBe(1);
      expect(badKey.stdout).toContain("APPLE_API_KEY must be the AuthKey_<id>.p8 file's contents");
      expect(badKey.stdout).toContain("APPLE_API_KEY_ID must be the 10-character");
      expect(badKey.stdout).toContain("APPLE_API_ISSUER must be the App Store Connect issuer ID");
      const both = runPreflight({ ...APPLE_API_GOOD, APPLE_ID: "a@b.c", APPLE_PASSWORD: "x" }, [
        "--scope",
        "macos",
      ]);
      expect(both.status).toBe(1);
      expect(both.stdout).toContain(
        "credentials for more than one mode are set (api-key, apple-id)"
      );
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
      WINDOWS_SIGNER_THUMBPRINT: OTHER_THUMBPRINT,
      ...APPLE_API_GOOD,
      APPLE_CERTIFICATE_PASSWORD: "wrong-apple-password-value",
      UPDATE_SIGNING_KEY: k.pem,
    };
    const notSecret = new Set([
      "APPLE_SIGNING_IDENTITY",
      "APPLE_TEAM_ID",
      "APPLE_API_KEY_ID",
      "WINDOWS_SIGNER_THUMBPRINT",
    ]);
    for (const env of [secrets, { ...AZURE_GOOD, AZURE_SIGNING_TENANT_ID: "bad" }]) {
      const r = runPreflight({ GITHUB_REF: "refs/tags/v9.9.9", ...env });
      const output = r.stdout + r.stderr;
      expect(r.status).toBe(1); // wrong passwords, unmatched key, missing categories
      for (const [name, value] of Object.entries(env)) {
        if (notSecret.has(name) || !/SECRET|PASSWORD|KEY$|CERTIFICATE$|ISSUER/.test(name)) continue;
        for (const piece of value
          .split("\n")
          .filter((l) => l.length > 12 && !l.startsWith("-----"))) {
          expect(output, name).not.toContain(piece);
        }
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
function fakeApp(dir: string, infoPlist: string): string {
  const app = join(dir, "kai.app");
  const macho = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7, 0, 0, 1, 0, 0, 0, 0]);
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(app, "Contents", "Resources", "resources", "node"), { recursive: true });
  writeFileSync(join(app, "Contents", "MacOS", "kai"), macho);
  writeFileSync(join(app, "Contents", "Resources", "resources", "node", "node"), macho);
  writeFileSync(join(app, "Contents", "Resources", "icon.icns"), "not code");
  writeFileSync(join(app, "Contents", "Info.plist"), infoPlist);
  return app;
}

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleExecutable</key><string>kai</string></dict></plist>
`;

/**
 * Every failure the script means goes through its fail(), which prints "::error::macOS packaging".
 * On Windows, Git Bash itself has died mid-run with nothing on stderr (exit 4 on the windows-11-arm
 * runner, where its x64 binaries run emulated, in a run that passed before and after). Such a run
 * is retried once; a real failure of the script fails both times, and the report keeps the first.
 */
function runMacosPackage(env: Record<string, string>, infoPlist = INFO_PLIST) {
  const first = runMacosPackageOnce(env, infoPlist);
  const silentCrash =
    process.platform === "win32" &&
    first.status !== 0 &&
    !(first.stderr ?? "").includes("::error::macOS packaging");
  if (!silentCrash) return first;
  const second = runMacosPackageOnce(env, infoPlist);
  return {
    ...second,
    report: `${second.report}\n--- first attempt (Git Bash died without an error) ---\n${first.report}`,
  };
}

function runMacosPackageOnce(env: Record<string, string>, infoPlist: string) {
  const dir = mkdtempSync(join(work, "macos-"));
  const app = fakeApp(dir, infoPlist);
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
      // Git Bash forks slowly: one packaging run takes 30-60 s on a busy Windows machine.
      timeout: 240_000,
    }
  );
  const log = readFileSync(calls, "utf8").split("\n").filter(Boolean);
  const at = (re: RegExp) => log.findIndex((l) => re.test(l));
  // What a failed assertion shows: the exit, the output and the tools called, the last one being
  // where the run stopped.
  const report = [
    `status=${r.status} signal=${r.signal}${r.error ? ` error=${r.error.message}` : ""}`,
    `--- stdout ---\n${r.stdout}`,
    `--- stderr ---\n${r.stderr}`,
    `--- tools called ---\n${log.join("\n")}`,
  ].join("\n");
  return { ...r, log, at, out, dir, report };
}

describe.skipIf(!bash)(
  "macOS signing and notarization order (macos-package.sh)",
  { timeout: 600_000 },
  () => {
    it("signs inside-out, notarizes and staples the app, then builds, signs and notarizes the DMG FROM it", () => {
      const r = runMacosPackage({
        ...APPLE_GOOD,
        APPLE_CERTIFICATE: p12 ?? Buffer.from("0").toString("base64"),
        KAI_REQUIRE_SIGNING: "1",
      });
      expect(r.status, r.report).toBe(0);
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
        spawnSync(bash!, ["-c", `find '${posix(r.dir)}' -name certificate.p12`], {
          encoding: "utf8",
        }).stdout
      ).toBe("");
    });

    it("when signing is required, missing credentials fail before anything is signed or built", () => {
      for (const env of REQUIRED_ENVS) {
        const r = runMacosPackage(env);
        expect(r.status).not.toBe(0);
        expect(r.stderr).toContain("signing and notarization are required for this build");
        expect(r.stderr).toContain(
          "APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD APPLE_SIGNING_IDENTITY APPLE_TEAM_ID and either APPLE_API_KEY APPLE_API_KEY_ID APPLE_API_ISSUER (preferred) or APPLE_ID APPLE_PASSWORD"
        );
        expect(r.log.filter((l) => /^(codesign|security|xcrun|hdiutil)/.test(l))).toEqual([]);
        expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(false);
      }
    });

    it("a development build without credentials makes an UNSIGNED disk image and calls no signing tool", () => {
      const r = runMacosPackage({});
      expect(r.status, r.report).toBe(0);
      expect(r.stdout + r.stderr).toContain("UNSIGNED");
      expect(r.log.filter((l) => /^(codesign|security|xcrun|spctl)/.test(l))).toEqual([]);
      expect(r.at(/^hdiutil create /)).toBeGreaterThanOrEqual(0);
      expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(true);
    });

    it("KAI_ALLOW_UNSIGNED_INSTALLERS: a tag without any Apple credential builds unsigned, a partial set fails", () => {
      const r = runMacosPackage(UNSIGNED_TAG);
      expect(r.status, r.report).toBe(0);
      expect(r.stdout).toContain("UNSIGNED, un-notarized disk image for this release");
      expect(r.log.filter((l) => /^(codesign|security|xcrun|spctl)/.test(l))).toEqual([]);
      expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(true);
      const partial = runMacosPackage({ ...UNSIGNED_TAG, APPLE_TEAM_ID: "TEAMID1234" });
      expect(partial.status).not.toBe(0);
      expect(partial.stderr).toContain("signing and notarization are required for this build");
    });

    it("an Info.plist that cannot be read falls back to the bundle's name", () => {
      // On macOS PlistBuddy prints its error on stdout; that text is not an executable's name.
      const r = runMacosPackage({}, "not a property list");
      expect(r.status, r.report).toBe(0);
      expect(existsSync(join(r.out, "kai_9.9.9_aarch64.dmg"))).toBe(true);
    });

    it("notarizes with an App Store Connect API key from a 0600 file, never a secret on a command line", () => {
      const r = runMacosPackage({
        ...APPLE_API_GOOD,
        APPLE_CERTIFICATE: p12 ?? Buffer.from("0").toString("base64"),
        KAI_REQUIRE_SIGNING: "1",
      });
      expect(r.status, r.report).toBe(0);
      const store = r.log.find((l) => l.startsWith("xcrun notarytool store-credentials ")) ?? "";
      expect(store).toMatch(
        /--key \S+notary-key\.p8 --key-id ABCDE12345 --issuer 12345678-90ab-cdef-1234-567890abcdef/
      );
      expect(store).not.toContain("--password");
      // The key's body never reaches an argument list or the output, and its file is gone.
      const body = APPLE_API_GOOD.APPLE_API_KEY.split("\n")[1];
      expect(r.log.join("\n")).not.toContain(body);
      expect(r.stdout + r.stderr).not.toContain(body);
      expect(
        spawnSync(bash!, ["-c", `find '${posix(r.dir)}' -name notary-key.p8`], { encoding: "utf8" })
          .stdout
      ).toBe("");
      expect(r.stdout).toContain("SIGNED AND NOTARIZED");
    });

    it("the Apple ID fallback still works, and both notarization modes at once fail", () => {
      const appleId = runMacosPackage({
        ...APPLE_GOOD,
        APPLE_CERTIFICATE: p12 ?? Buffer.from("0").toString("base64"),
        KAI_REQUIRE_SIGNING: "1",
      });
      expect(appleId.status, appleId.report).toBe(0);
      expect(appleId.log.find((l) => l.includes("store-credentials"))).toContain(
        "--apple-id release@example.test"
      );
      const both = runMacosPackage({ ...APPLE_API_GOOD, APPLE_ID: "a@b.c", APPLE_PASSWORD: "x" });
      expect(both.status).not.toBe(0);
      expect(both.stderr).toContain("credentials for both an API key");
      expect(both.log.filter((l) => /^(codesign|security|xcrun)/.test(l))).toEqual([]);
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
  }
);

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
    expect(r.stdout).toContain("the pfx mode is only partly configured");
    expect(r.stdout).toContain("WINDOWS_CERTIFICATE_PASSWORD, WINDOWS_SIGNER_THUMBPRINT");
    expect(r.stdout).not.toContain("QUFBQQ==");
  });

  it("names both modes when signing is required and nothing is configured", () => {
    const r = runWindowsSign(["-Prepare"], { GITHUB_REF: "refs/tags/v9.9.9" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(
      "pfx (WINDOWS_CERTIFICATE, WINDOWS_CERTIFICATE_PASSWORD, WINDOWS_SIGNER_THUMBPRINT)"
    );
    expect(r.stdout).toContain("azure-trusted-signing (AZURE_SIGNING_TENANT_ID");
  });

  it("public variables without secrets build unsigned (a run outside the release environment)", () => {
    const r = runWindowsSign(["-Prepare"], {
      WINDOWS_SIGNING_MODE: "pfx",
      WINDOWS_SIGNER_THUMBPRINT: OTHER_THUMBPRINT,
    });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.githubEnv).toContain("KAI_WINDOWS_SIGNING=0");
  });

  it("refuses both modes at once, an unknown mode and another mode's leftovers", () => {
    const both = runWindowsSign(["-Prepare"], { ...PFX_GOOD, ...AZURE_GOOD });
    expect(both.status).toBe(1);
    expect(both.stdout).toContain(
      "credentials for more than one mode are set (pfx, azure-trusted-signing)"
    );
    const unknown = runWindowsSign(["-Prepare"], { WINDOWS_SIGNING_MODE: "hsm" });
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toContain("WINDOWS_SIGNING_MODE is 'hsm'");
    const leftover = runWindowsSign(["-Prepare"], {
      WINDOWS_SIGNING_MODE: "azure-trusted-signing",
      ...AZURE_GOOD,
      WINDOWS_CERTIFICATE: "QUFBQQ==",
    });
    expect(leftover.status).toBe(1);
    expect(leftover.stdout).toContain(
      "mode azure-trusted-signing is in use, but WINDOWS_CERTIFICATE"
    );
    for (const r of [both, unknown, leftover]) {
      expect(r.githubEnv).not.toContain("KAI_WINDOWS_SIGNING=1");
      expect(r.stdout).not.toContain(AZURE_GOOD.AZURE_SIGNING_CLIENT_SECRET);
    }
  });

  it.skipIf(!pfx)(
    "pfx: a certificate whose thumbprint is not the pinned one is refused and deleted",
    () => {
      const r = runWindowsSign(["-Prepare"], {
        ...PFX_GOOD,
        WINDOWS_SIGNER_THUMBPRINT: OTHER_THUMBPRINT,
      });
      expect(r.status).toBe(1);
      expect(r.stdout).toContain(
        `has thumbprint ${pfx!.thumbprint}, not WINDOWS_SIGNER_THUMBPRINT`
      );
      expect(r.stdout).not.toContain(P12_PASSWORD);
      expect(existsSync(join(work, "kai-codesign.pfx"))).toBe(false);
      expect(r.githubEnv).not.toContain("KAI_WINDOWS_SIGNING=1");
    }
  );

  it("azure-trusted-signing: writes the dlib metadata (no secret in it) and selects the mode", () => {
    const dlib = join(work, "Azure.CodeSigning.Dlib.dll");
    writeFileSync(dlib, "stand-in");
    const r = runWindowsSign(["-Prepare"], {
      WINDOWS_SIGNING_MODE: "azure-trusted-signing",
      ...AZURE_GOOD,
      KAI_TRUSTED_SIGNING_DLIB: dlib,
    });
    const metadata = JSON.parse(
      readFileSync(join(work, "kai-trusted-signing.json"), "utf8").replace(/^\uFEFF/, "")
    );
    expect(metadata).toMatchObject({
      Endpoint: AZURE_GOOD.AZURE_SIGNING_ENDPOINT,
      CodeSigningAccountName: AZURE_GOOD.AZURE_SIGNING_ACCOUNT,
      CertificateProfileName: AZURE_GOOD.AZURE_SIGNING_PROFILE,
    });
    expect(metadata.ExcludeCredentials).toContain("AzureCliCredential");
    expect(metadata.ExcludeCredentials).not.toContain("EnvironmentCredential");
    expect(JSON.stringify(metadata)).not.toContain(AZURE_GOOD.AZURE_SIGNING_CLIENT_SECRET);
    expect(r.stdout + r.stderr).not.toContain(AZURE_GOOD.AZURE_SIGNING_CLIENT_SECRET);
    // Only non-secret results are handed to later steps.
    expect(r.githubEnv).toContain(
      `KAI_WINDOWS_SIGNER_SUBJECT=${AZURE_GOOD.WINDOWS_SIGNER_SUBJECT}`
    );
    expect(r.githubEnv).not.toMatch(
      /AZURE_CLIENT_SECRET|KAI_SIGN_DLIB|KAI_SIGN_METADATA|KAI_SIGN_PFX/
    );
    if (r.status === 0) {
      expect(r.githubEnv).toContain("KAI_WINDOWS_SIGNING_MODE=azure-trusted-signing");
      expect(r.githubEnv).toContain("KAI_WINDOWS_SIGNING=1");
    } else {
      // A machine without the Windows SDK stops at finding the x64 signtool.
      expect(r.stdout + r.stderr).toContain("signtool.exe (x64) not found");
    }
  });

  it("the post-build check refuses a required build that did not sign", () => {
    const r = runWindowsSign(["-Verify", work], { GITHUB_REF: "refs/tags/v9.9.9" });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("Windows signing is required, but this build did not sign");
  });

  it("KAI_ALLOW_UNSIGNED_INSTALLERS: a tag without any Windows credential builds unsigned", () => {
    const r = runWindowsSign(["-Prepare"], UNSIGNED_TAG);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("building UNSIGNED installers for this release");
    expect(r.githubEnv).toContain("KAI_WINDOWS_SIGNING=0");
    const verify = runWindowsSign(["-Verify", work], { ...UNSIGNED_TAG, KAI_WINDOWS_SIGNING: "0" });
    expect(verify.status, verify.stdout).toBe(0);
    // The check still fails when -Prepare never said the build is unsigned on purpose.
    expect(runWindowsSign(["-Verify", work], UNSIGNED_TAG).status).toBe(1);
    // A half-configured certificate is a mistake, not an unsigned build.
    const partial = runWindowsSign(["-Prepare"], {
      ...UNSIGNED_TAG,
      WINDOWS_CERTIFICATE: "QUFBQQ==",
    });
    expect(partial.status).toBe(1);
  });

  it("-Cleanup removes a decoded certificate left behind", () => {
    writeFileSync(join(work, "kai-codesign.pfx"), "leftover");
    const r = runWindowsSign(["-Cleanup"], {});
    expect(r.status).toBe(0);
    expect(existsSync(join(work, "kai-codesign.pfx"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Signer pin (L8): a valid signature is not enough, it must be the expected signer's. Real
// Authenticode signatures: a copy of hostname.exe is validly signed by "Microsoft Windows"
// (catalog signature, found by hash) on every Windows machine; Edge's msedge.exe, when present,
// by "Microsoft Corporation", a different signer.
// ---------------------------------------------------------------------------------------------

const MICROSOFT_WINDOWS =
  "CN=Microsoft Windows, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";
const windowsAuthenticode = process.platform === "win32" && powershell !== null;

function signedFolder(): { dir: string; exe: string } {
  const dir = mkdtempSync(join(work, "signed-"));
  const exe = join(dir, "kai_9.9.9_x64-setup.exe");
  const system = process.env.SystemRoot ?? "C:\\Windows";
  writeFileSync(exe, readFileSync(join(system, "System32", "hostname.exe")));
  return { dir, exe };
}

describe.skipIf(!windowsAuthenticode)(
  "Windows signer pin (windows-sign.ps1 -Verify, smoke-windows.ps1)",
  () => {
    it("-Verify accepts the pinned signer and refuses any other valid signer or no pin", () => {
      const { dir } = signedFolder();
      const env = { KAI_WINDOWS_SIGNING: "1" };
      const ok = runWindowsSign(["-Verify", dir], {
        ...env,
        KAI_WINDOWS_SIGNER_SUBJECT: MICROSOFT_WINDOWS,
      });
      expect(ok.status, ok.stdout + ok.stderr).toBe(0);
      expect(ok.stdout).toContain("validly signed by the expected signer");
      const other = runWindowsSign(["-Verify", dir], {
        ...env,
        KAI_WINDOWS_SIGNER_SUBJECT: AZURE_GOOD.WINDOWS_SIGNER_SUBJECT,
      });
      expect(other.status).toBe(1);
      expect(other.stdout).toContain(`not the expected '${AZURE_GOOD.WINDOWS_SIGNER_SUBJECT}'`);
      const thumb = runWindowsSign(["-Verify", dir], {
        ...env,
        KAI_WINDOWS_SIGNER_THUMBPRINT: OTHER_THUMBPRINT,
      });
      expect(thumb.status).toBe(1);
      expect(thumb.stdout).toContain(`not the expected ${OTHER_THUMBPRINT}`);
      const none = runWindowsSign(["-Verify", dir], env);
      expect(none.status).toBe(1);
      expect(none.stdout).toContain("no expected signer is configured");
    });

    const smoke = (installer: string, extra: string[]) =>
      spawnSync(
        powershell!,
        [
          "-NoProfile",
          "-NonInteractive",
          "-File",
          join(repo, "scripts/release/smoke-windows.ps1"),
          "-Format",
          "nsis",
          "-Installer",
          installer,
          "-Version",
          "9.9.9",
          "-SignatureOnly",
          ...extra,
        ],
        { encoding: "utf8", timeout: 60_000 }
      );

    it("the smoke test requires the pinned signer, not just any valid signature", () => {
      const { exe } = signedFolder();
      const ok = smoke(exe, ["-RequireSignature", "-ExpectedSubject", MICROSOFT_WINDOWS]);
      expect(ok.status, ok.stdout).toBe(0);
      expect(ok.stdout).toContain("SIGNATURE CHECK PASSED");
      const other = smoke(exe, ["-RequireSignature", "-ExpectedThumbprint", OTHER_THUMBPRINT]);
      expect(other.status).toBe(1);
      expect(other.stdout).toContain(`not the expected ${OTHER_THUMBPRINT}`);
      const unpinned = smoke(exe, ["-RequireSignature"]);
      expect(unpinned.status).toBe(1);
      expect(unpinned.stdout).toContain("no expected signer was given");
      const unsigned = join(work, "unsigned-setup.exe");
      writeFileSync(unsigned, "MZ not really a program");
      const bad = smoke(unsigned, ["-RequireSignature", "-ExpectedSubject", MICROSOFT_WINDOWS]);
      expect(bad.status).toBe(1);
      expect(bad.stdout).toContain("is not validly signed");
    });
  }
);
