#!/usr/bin/env node
/**
 * Release signing preflight (KAI_REQUIRE_SIGNING).
 *
 *   node scripts/release/signing-preflight.mjs [--scope all|windows|macos|updater]
 *                                              [--public-key src-tauri/update-public-key.hex]
 *
 * Decides whether this build must be signed and checks the credentials it would sign with,
 * BEFORE an hour of platform builds:
 *
 * - Signing is REQUIRED when the run is for a release tag (GITHUB_REF = refs/tags/v...), the
 *   only ref the publish job releases from, or when KAI_REQUIRE_SIGNING is 1/true. On a tag
 *   it cannot be switched off: KAI_REQUIRE_SIGNING=0 is ignored there.
 * - Each credential category is "complete", "missing" or "partial". When signing is
 *   required, anything but complete fails, naming the missing secrets (never their values).
 *   A partial category always fails: half a configuration is never what anyone meant.
 * - A present credential is also checked for shape (base64 certificates that open with
 *   their password, a 10-character team ID, a Developer ID identity, a PKCS#8 Ed25519 key
 *   whose public half equals the key compiled into the app), so a wrong secret fails here.
 *
 * Exit code 1 on any error. Writes `require_signing=true|false` to $GITHUB_OUTPUT and a
 * table to $GITHUB_STEP_SUMMARY when they are set. Never prints a secret's value.
 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createSecureContext } from "node:tls";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CATEGORIES = [
  {
    id: "windows",
    label: "Windows Authenticode signing",
    secrets: ["WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD"],
  },
  {
    id: "macos-signing",
    label: "macOS Developer ID signing",
    secrets: ["APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_SIGNING_IDENTITY"],
  },
  {
    id: "macos-notarization",
    label: "macOS notarization",
    secrets: ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"],
  },
  { id: "updater", label: "In-app updater signing", secrets: ["UPDATE_SIGNING_KEY"] },
];

export const SCOPES = {
  all: ["windows", "macos-signing", "macos-notarization", "updater"],
  windows: ["windows"],
  macos: ["macos-signing", "macos-notarization"],
  updater: ["updater"],
};

const TRUE = new Set(["1", "true", "yes"]);
const set = (env, name) => typeof env[name] === "string" && env[name].trim() !== "";

/** Whether this run must be signed, and why. A release tag always requires it. */
export function signingRequirement(env) {
  const ref = env.GITHUB_REF ?? "";
  if (/^refs\/tags\/v/.test(ref)) {
    return {
      required: true,
      reason: `${ref} is a release tag: production artifacts are published from it`,
    };
  }
  if (
    TRUE.has(
      String(env.KAI_REQUIRE_SIGNING ?? "")
        .trim()
        .toLowerCase()
    )
  ) {
    return { required: true, reason: "KAI_REQUIRE_SIGNING is set" };
  }
  return {
    required: false,
    reason: "not a release tag and KAI_REQUIRE_SIGNING is not set (development build)",
  };
}

/** Decodes base64 strictly; null when it is not base64 or decodes to nothing. */
function base64Bytes(text) {
  const clean = text.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return null;
  const bytes = Buffer.from(clean, "base64");
  return bytes.length > 0 ? bytes : null;
}

/** Problems with a base64 PKCS#12 certificate and its password (messages never hold either). */
function checkPkcs12(env, certName, passwordName) {
  const bytes = base64Bytes(env[certName]);
  if (!bytes)
    return {
      errors: [`${certName} is not base64 (store the .p12/.pfx file base64-encoded)`],
      warnings: [],
    };
  if (bytes[0] !== 0x30)
    return { errors: [`${certName} does not decode to a PKCS#12 (.p12/.pfx) file`], warnings: [] };
  try {
    createSecureContext({ pfx: bytes, passphrase: env[passwordName] });
    return { errors: [], warnings: [] };
  } catch (e) {
    const msg = String(e && e.message ? e.message : e);
    if (/mac verify failure|bad decrypt|invalid password/i.test(msg)) {
      return {
        errors: [`${passwordName} does not open ${certName} (wrong password)`],
        warnings: [],
      };
    }
    // OpenSSL 3 cannot read some older PKCS#12 encodings; the platform signing step can.
    return {
      errors: [],
      warnings: [
        `${certName} could not be opened here to check it (${msg.split("\n")[0]}); the signing step will`,
      ],
    };
  }
}

/** Public half of a PKCS#8 Ed25519 private key as the app stores it (32 bytes, hex). */
export function ed25519PublicHex(pem) {
  const key = createPrivateKey({ key: pem, format: "pem" });
  if (key.asymmetricKeyType !== "ed25519")
    throw new Error(`not an Ed25519 key (${key.asymmetricKeyType})`);
  return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");
}

function checkUpdateKey(env, publicKeyHex) {
  const key = env.UPDATE_SIGNING_KEY.replace(/\r\n/g, "\n");
  if (key.includes("BEGIN ENCRYPTED PRIVATE KEY")) {
    return [
      "UPDATE_SIGNING_KEY is passphrase-protected; CI cannot type a passphrase (RELEASE_GUIDE.md 1.3)",
    ];
  }
  if (key.includes("BEGIN OPENSSH PRIVATE KEY")) {
    return [
      "UPDATE_SIGNING_KEY is an OpenSSH key; it must be a PKCS#8 PEM Ed25519 key (RELEASE_GUIDE.md 1.3)",
    ];
  }
  if (!/-----BEGIN PRIVATE KEY-----[\s\S]*-----END PRIVATE KEY-----/.test(key)) {
    return [
      "UPDATE_SIGNING_KEY is not a PKCS#8 PEM private key (the whole file, BEGIN to END line)",
    ];
  }
  if (key.trim().split("\n").length < 2) {
    return [
      "UPDATE_SIGNING_KEY has lost its line breaks (pasted as one line); paste the PEM file as it is",
    ];
  }
  let derived;
  try {
    derived = ed25519PublicHex(key);
  } catch (e) {
    return [
      `UPDATE_SIGNING_KEY is not a usable Ed25519 private key (${String(e.message).split("\n")[0]})`,
    ];
  }
  if (publicKeyHex && derived !== publicKeyHex) {
    return [
      `UPDATE_SIGNING_KEY does not match src-tauri/update-public-key.hex (signing key's public half ${derived}, compiled into the app ${publicKeyHex}): every installed app would refuse a release signed with it`,
    ];
  }
  return [];
}

/** Shape checks for one complete category: { errors, warnings }. */
function validate(id, env, publicKeyHex) {
  switch (id) {
    case "windows":
      return checkPkcs12(env, "WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD");
    case "macos-signing": {
      const r = checkPkcs12(env, "APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD");
      const identity = env.APPLE_SIGNING_IDENTITY.trim();
      if (
        !/^Developer ID Application: .+\([A-Z0-9]{10}\)$/.test(identity) &&
        !/^[0-9A-Fa-f]{40}$/.test(identity)
      ) {
        r.errors.push(
          'APPLE_SIGNING_IDENTITY must name a "Developer ID Application: <name> (<TEAMID>)" identity (or its SHA-1): only Developer ID certificates can be notarized for distribution outside the App Store'
        );
      }
      return r;
    }
    case "macos-notarization": {
      const errors = [];
      if (!/^[A-Z0-9]{10}$/.test(env.APPLE_TEAM_ID.trim()))
        errors.push("APPLE_TEAM_ID must be the 10-character Apple team ID");
      if (!env.APPLE_ID.includes("@"))
        errors.push("APPLE_ID must be the Apple account's e-mail address");
      const identity = env.APPLE_SIGNING_IDENTITY ?? "";
      const team = /\(([A-Z0-9]{10})\)$/.exec(identity.trim());
      if (team && env.APPLE_TEAM_ID.trim() !== team[1]) {
        errors.push(
          "APPLE_TEAM_ID is not the team in APPLE_SIGNING_IDENTITY: notarization would reject the signature"
        );
      }
      return { errors, warnings: [] };
    }
    case "updater":
      return { errors: checkUpdateKey(env, publicKeyHex), warnings: [] };
    default:
      return { errors: [], warnings: [] };
  }
}

/** The whole check: what is required, the state of each category, and the verdict. */
export function checkSigning(env, { scope = "all", publicKeyHex = null } = {}) {
  const ids = SCOPES[scope];
  if (!ids) throw new Error(`unknown scope ${scope}; one of ${Object.keys(SCOPES).join(", ")}`);
  const requirement = signingRequirement(env);
  const errors = [];
  const warnings = [];
  const categories = CATEGORIES.filter((c) => ids.includes(c.id)).map((c) => {
    const missing = c.secrets.filter((s) => !set(env, s));
    const state =
      missing.length === 0
        ? "complete"
        : missing.length === c.secrets.length
          ? "missing"
          : "partial";
    if (state === "partial") {
      errors.push(`${c.label}: only partly configured; missing ${missing.join(", ")}`);
    } else if (state === "missing") {
      (requirement.required ? errors : warnings).push(
        requirement.required
          ? `${c.label}: required for this build, but not configured; missing ${missing.join(", ")}`
          : `${c.label}: not configured; this build's artifacts will not be signed for it`
      );
    } else {
      const r = validate(c.id, env, publicKeyHex);
      errors.push(...r.errors.map((e) => `${c.label}: ${e}`));
      warnings.push(...r.warnings.map((w) => `${c.label}: ${w}`));
    }
    return { id: c.id, label: c.label, state, missing };
  });
  return { ...requirement, scope, categories, errors, warnings, ok: errors.length === 0 };
}

function main(argv, env) {
  const arg = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  const here = dirname(fileURLToPath(import.meta.url));
  const keyFile = arg("--public-key", resolve(here, "../../src-tauri/update-public-key.hex"));
  const publicKeyHex = readFileSync(keyFile, "utf8").trim().toLowerCase();
  const result = checkSigning(env, { scope: arg("--scope", "all"), publicKeyHex });

  console.log(`Signing ${result.required ? "REQUIRED" : "not required"}: ${result.reason}.`);
  for (const c of result.categories) {
    const detail = c.state === "complete" ? "" : ` (missing: ${c.missing.join(", ")})`;
    console.log(`  ${c.state.padEnd(8)} ${c.label}${detail}`);
  }
  for (const w of result.warnings) console.log(`::warning::${w}`);
  for (const e of result.errors) console.log(`::error::${e}`);

  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `require_signing=${result.required}\n`);
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = result.categories
      .map((c) => `| ${c.label} | ${c.state} | ${c.missing.join(", ") || "-"} |`)
      .join("\n");
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Release signing (${result.scope})\n\nSigning ${result.required ? "**required**" : "not required"}: ${result.reason}.\n\n| Category | State | Missing secrets |\n|---|---|---|\n${rows}\n\n` +
        result.errors.map((e) => `- :x: ${e}\n`).join("") +
        result.warnings.map((w) => `- :warning: ${w}\n`).join("") +
        "\n"
    );
  }
  if (!result.ok) {
    console.log(
      `Release signing preflight FAILED (${result.errors.length} problem(s)). Add or fix the secrets named above (RELEASE_GUIDE.md, section 1); nothing was built.`
    );
    return 1;
  }
  console.log("Release signing preflight passed.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
