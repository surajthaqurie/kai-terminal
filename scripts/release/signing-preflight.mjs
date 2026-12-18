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
 * - One exception, for the time before the platform certificates exist: with
 *   KAI_ALLOW_UNSIGNED_INSTALLERS=1 (set in release.yml) a platform (Windows, macOS) that has NO
 *   credential at all may ship unsigned installers, with a warning. A platform with any
 *   credential must still be complete, and the updater key is never covered by it.
 * - Each credential category is "complete", "missing" or "partial". When signing is
 *   required, anything but complete fails, naming the missing secrets (never their values).
 *   A partial category always fails: half a configuration is never what anyone meant.
 * - Some categories can be satisfied in more than one way (a "mode"):
 *   - Windows: an exportable .pfx (`pfx`) or Azure Trusted Signing, now called Artifact
 *     Signing (`azure-trusted-signing`), for a certificate whose key lives in Microsoft's HSM.
 *     The repository variable WINDOWS_SIGNING_MODE picks one; unset, the mode is inferred from
 *     which credentials exist, and credentials for both modes at once fail (say which one).
 *   - macOS notarization: an App Store Connect API key (`api-key`, preferred: no password on
 *     any command line) or an Apple ID with an app-specific password (`apple-id`).
 * - A present credential is also checked for shape (base64 certificates that open with
 *   their password, GUIDs, the Trusted Signing endpoint, a 10-character team ID, a Developer
 *   ID identity, a PKCS#8 Ed25519 key whose public half equals the key compiled into the
 *   app), so a wrong secret fails here.
 *
 * Exit code 1 on any error. Writes `require_signing`, `require_windows_signature` and
 * `require_macos_signature` (true|false; the last two say whether that platform's installers
 * must be signed) to $GITHUB_OUTPUT and a table to $GITHUB_STEP_SUMMARY when they are set.
 * Never prints a secret's value.
 */
import { createPrivateKey, createPublicKey } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { createSecureContext } from "node:tls";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Credential categories. `modes` lists the ways to satisfy one: the `secrets` it needs and the
 * public repository `vars` (signer pins, account names). Variables are visible to every run,
 * secrets only to runs in the protected `release` environment, so whether a mode is configured
 * at all is decided by its secrets alone. `modeVar` (Windows) selects a mode explicitly.
 */
export const CATEGORIES = [
  {
    id: "windows",
    label: "Windows Authenticode signing",
    modeVar: "WINDOWS_SIGNING_MODE",
    modes: [
      {
        id: "pfx",
        secrets: ["WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD"],
        vars: ["WINDOWS_SIGNER_THUMBPRINT"],
      },
      {
        id: "azure-trusted-signing",
        secrets: [
          "AZURE_SIGNING_TENANT_ID",
          "AZURE_SIGNING_CLIENT_ID",
          "AZURE_SIGNING_CLIENT_SECRET",
        ],
        vars: [
          "AZURE_SIGNING_ENDPOINT",
          "AZURE_SIGNING_ACCOUNT",
          "AZURE_SIGNING_PROFILE",
          "WINDOWS_SIGNER_SUBJECT",
        ],
      },
    ],
  },
  {
    id: "macos-signing",
    label: "macOS Developer ID signing",
    modes: [
      {
        id: "default",
        secrets: ["APPLE_CERTIFICATE", "APPLE_CERTIFICATE_PASSWORD", "APPLE_SIGNING_IDENTITY"],
      },
    ],
  },
  {
    id: "macos-notarization",
    label: "macOS notarization",
    modes: [
      {
        id: "api-key",
        secrets: ["APPLE_API_KEY", "APPLE_API_KEY_ID", "APPLE_API_ISSUER", "APPLE_TEAM_ID"],
      },
      { id: "apple-id", secrets: ["APPLE_ID", "APPLE_PASSWORD", "APPLE_TEAM_ID"] },
    ],
  },
  {
    id: "updater",
    label: "In-app updater signing",
    modes: [{ id: "default", secrets: ["UPDATE_SIGNING_KEY"] }],
  },
];

export const SCOPES = {
  all: ["windows", "macos-signing", "macos-notarization", "updater"],
  windows: ["windows"],
  macos: ["macos-signing", "macos-notarization"],
  updater: ["updater"],
};

/** The categories that together sign one platform's installers. The updater key is not one. */
export const PLATFORMS = {
  windows: ["windows"],
  macos: ["macos-signing", "macos-notarization"],
};

const TRUE = new Set(["1", "true", "yes"]);
const isTrue = (value) =>
  TRUE.has(
    String(value ?? "")
      .trim()
      .toLowerCase()
  );
const set = (env, name) => typeof env[name] === "string" && env[name].trim() !== "";
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether this run must be signed, and why. A release tag always requires it. */
export function signingRequirement(env) {
  const ref = env.GITHUB_REF ?? "";
  if (/^refs\/tags\/v/.test(ref)) {
    return {
      required: true,
      reason: `${ref} is a release tag: production artifacts are published from it`,
    };
  }
  if (isTrue(env.KAI_REQUIRE_SIGNING)) {
    return { required: true, reason: "KAI_REQUIRE_SIGNING is set" };
  }
  return {
    required: false,
    reason: "not a release tag and KAI_REQUIRE_SIGNING is not set (development build)",
  };
}

/**
 * The platforms whose installers may be unsigned although this run requires signing:
 * KAI_ALLOW_UNSIGNED_INSTALLERS is on and none of the platform's credentials is set.
 */
export function unsignedPlatforms(env) {
  if (!isTrue(env.KAI_ALLOW_UNSIGNED_INSTALLERS)) return [];
  return Object.keys(PLATFORMS).filter((p) =>
    PLATFORMS[p].every(
      (id) =>
        categoryState(
          CATEGORIES.find((c) => c.id === id),
          env
        ).state === "missing"
    )
  );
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

/** The team ID in "Developer ID Application: Name (TEAMID)", or null. */
const teamOfIdentity = (identity) => /\(([A-Z0-9]{10})\)$/.exec((identity ?? "").trim())?.[1];

function checkTeamId(env, errors) {
  if (!/^[A-Z0-9]{10}$/.test(env.APPLE_TEAM_ID.trim()))
    errors.push("APPLE_TEAM_ID must be the 10-character Apple team ID");
  const team = teamOfIdentity(env.APPLE_SIGNING_IDENTITY);
  if (team && env.APPLE_TEAM_ID.trim() !== team) {
    errors.push(
      "APPLE_TEAM_ID is not the team in APPLE_SIGNING_IDENTITY: notarization would reject the signature"
    );
  }
}

/** Shape checks for one complete category in one mode: { errors, warnings }. */
function validate(id, mode, env, publicKeyHex) {
  switch (`${id}/${mode}`) {
    case "windows/pfx": {
      const r = checkPkcs12(env, "WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD");
      if (!/^[0-9A-F]{40}$/i.test(env.WINDOWS_SIGNER_THUMBPRINT.replace(/[\s:]/g, ""))) {
        r.errors.push(
          "WINDOWS_SIGNER_THUMBPRINT must be the certificate's SHA-1 thumbprint (40 hex characters); the build checks the .pfx has exactly this thumbprint and every signature is pinned to it"
        );
      }
      return r;
    }
    case "windows/azure-trusted-signing": {
      const errors = [];
      for (const name of ["AZURE_SIGNING_TENANT_ID", "AZURE_SIGNING_CLIENT_ID"]) {
        if (!GUID.test(env[name].trim())) errors.push(`${name} must be a GUID`);
      }
      if (
        !/^https:\/\/[a-z0-9-]+\.codesigning\.azure\.net\/?$/.test(
          env.AZURE_SIGNING_ENDPOINT.trim()
        )
      )
        errors.push(
          "AZURE_SIGNING_ENDPOINT must be the account's regional endpoint, https://<region>.codesigning.azure.net"
        );
      if (!/^[A-Za-z][A-Za-z0-9-]{1,22}[A-Za-z0-9]$/.test(env.AZURE_SIGNING_ACCOUNT.trim()))
        errors.push(
          "AZURE_SIGNING_ACCOUNT must be the Trusted Signing account name (3-24 letters, digits, hyphens)"
        );
      if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/.test(env.AZURE_SIGNING_PROFILE.trim()))
        errors.push(
          "AZURE_SIGNING_PROFILE must be the certificate profile name (letters, digits, hyphens)"
        );
      if (!/(^|,\s*)CN=[^,]+/.test(env.WINDOWS_SIGNER_SUBJECT.trim()))
        errors.push(
          'WINDOWS_SIGNER_SUBJECT must be the certificate subject exactly as Windows shows it ("CN=..., O=..., L=..., S=..., C=..."); every signature is pinned to it'
        );
      return { errors, warnings: [] };
    }
    case "macos-signing/default": {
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
    case "macos-notarization/apple-id": {
      const errors = [];
      checkTeamId(env, errors);
      if (!env.APPLE_ID.includes("@"))
        errors.push("APPLE_ID must be the Apple account's e-mail address");
      return { errors, warnings: [] };
    }
    case "macos-notarization/api-key": {
      const errors = [];
      checkTeamId(env, errors);
      if (!/^[A-Z0-9]{10}$/.test(env.APPLE_API_KEY_ID.trim()))
        errors.push("APPLE_API_KEY_ID must be the 10-character App Store Connect key ID");
      if (!GUID.test(env.APPLE_API_ISSUER.trim()))
        errors.push("APPLE_API_ISSUER must be the App Store Connect issuer ID (a GUID)");
      try {
        const key = createPrivateKey({
          key: env.APPLE_API_KEY.replace(/\r\n/g, "\n"),
          format: "pem",
        });
        if (key.asymmetricKeyType !== "ec") throw new Error(`a ${key.asymmetricKeyType} key`);
      } catch (e) {
        errors.push(
          `APPLE_API_KEY must be the AuthKey_<id>.p8 file's contents, as downloaded (PEM, EC key): ${String(e.message).split("\n")[0]}`
        );
      }
      return { errors, warnings: [] };
    }
    case "updater/default":
      return { errors: checkUpdateKey(env, publicKeyHex), warnings: [] };
    default:
      return { errors: [], warnings: [] };
  }
}

/** Every secret and variable a mode needs. */
export const namesOf = (mode) => [...mode.secrets, ...(mode.vars ?? [])];

/** What only `mode` uses (of `kind`: secrets or all names): it shows which mode someone set up. */
function uniqueTo(category, mode, names = namesOf) {
  return names(mode).filter(
    (n) => !category.modes.some((m) => m !== mode && namesOf(m).includes(n))
  );
}

const describeModes = (category) =>
  category.modes.length === 1
    ? namesOf(category.modes[0]).join(", ")
    : category.modes.map((m) => `${m.id} (${namesOf(m).join(", ")})`).join(" or ");

/**
 * Which mode of `category` this environment means, and its state:
 * { mode, state: complete|missing|partial, missing: [...], error? }.
 */
export function categoryState(category, env) {
  const secretsOf = (m) => m.secrets;
  let mode = null;
  if (category.modeVar && set(env, category.modeVar)) {
    const wanted = env[category.modeVar].trim().toLowerCase();
    mode = category.modes.find((m) => m.id === wanted);
    if (!mode) {
      return {
        mode: null,
        state: "partial",
        missing: [category.modeVar],
        error: `${category.modeVar} is "${wanted}"; it must be one of ${category.modes.map((m) => m.id).join(", ")}`,
      };
    }
  } else if (category.modes.length === 1) {
    mode = category.modes[0];
  } else {
    const touched = category.modes.filter((m) =>
      uniqueTo(category, m, secretsOf).some((n) => set(env, n))
    );
    if (touched.length > 1) {
      return {
        mode: null,
        state: "partial",
        missing: category.modeVar ? [category.modeVar] : [],
        error: `credentials for more than one mode are set (${touched.map((m) => m.id).join(", ")})${category.modeVar ? `; set ${category.modeVar} to the one to use and remove the others` : "; remove all but one"}`,
      };
    }
    mode = touched[0] ?? null;
    if (!mode) {
      const stray = category.modes.flatMap(secretsOf).filter((n) => set(env, n));
      return {
        mode: null,
        state: stray.length ? "partial" : "missing",
        missing: [describeModes(category)],
      };
    }
  }
  // Not configured unless at least one of the mode's secrets is there: the public variables
  // (a signer pin, an account name) are visible to runs that get no secrets at all.
  if (!mode.secrets.some((n) => set(env, n))) {
    return { mode: mode.id, state: "missing", missing: namesOf(mode) };
  }
  // Leftovers of another mode (an old .pfx after moving to Azure, a second signer pin) are a
  // mistake: the smoke tests would pin to whichever is set.
  const foreign = category.modes
    .filter((m) => m !== mode)
    .flatMap((m) => uniqueTo(category, m))
    .filter((n) => set(env, n));
  if (foreign.length) {
    return {
      mode: mode.id,
      state: "partial",
      missing: [],
      error: `mode ${mode.id} is in use, but ${foreign.join(", ")} (another mode's settings) ${foreign.length > 1 ? "are" : "is"} also set; remove ${foreign.length > 1 ? "them" : "it"}`,
    };
  }
  const missing = namesOf(mode).filter((n) => !set(env, n));
  return { mode: mode.id, state: missing.length === 0 ? "complete" : "partial", missing };
}

/**
 * The whole check: what is required, the state of each category, and the verdict.
 * `validateValues: false` checks which credentials are present and skips the shape checks of
 * their values: for a caller that knows secret names only (check-release-config.mjs, which asks
 * the GitHub API; GitHub never returns a secret's value).
 */
export function checkSigning(
  env,
  { scope = "all", publicKeyHex = null, validateValues = true } = {}
) {
  const ids = SCOPES[scope];
  if (!ids) throw new Error(`unknown scope ${scope}; one of ${Object.keys(SCOPES).join(", ")}`);
  const requirement = signingRequirement(env);
  const unsigned = requirement.required ? unsignedPlatforms(env) : [];
  const mayBeUnsigned = new Set(unsigned.flatMap((p) => PLATFORMS[p]));
  const errors = [];
  const warnings = [];
  const categories = CATEGORIES.filter((c) => ids.includes(c.id)).map((c) => {
    const s = categoryState(c, env);
    const modeLabel = s.mode && c.modes.length > 1 ? ` (${s.mode})` : "";
    if (s.error) {
      errors.push(`${c.label}: ${s.error}`);
    } else if (s.state === "partial") {
      errors.push(
        `${c.label}${modeLabel}: only partly configured; missing ${s.missing.join(", ")}`
      );
    } else if (s.state === "missing" && mayBeUnsigned.has(c.id)) {
      warnings.push(
        `${c.label}: not configured; KAI_ALLOW_UNSIGNED_INSTALLERS lets this release ship UNSIGNED installers for this platform`
      );
    } else if (s.state === "missing") {
      (requirement.required ? errors : warnings).push(
        requirement.required
          ? `${c.label}: required for this build, but not configured; missing ${s.missing.join(", ")}`
          : `${c.label}: not configured; this build's artifacts will not be signed for it`
      );
    } else if (validateValues) {
      const r = validate(c.id, s.mode, env, publicKeyHex);
      errors.push(...r.errors.map((e) => `${c.label}${modeLabel}: ${e}`));
      warnings.push(...r.warnings.map((w) => `${c.label}${modeLabel}: ${w}`));
    }
    return { id: c.id, label: c.label, mode: s.mode, state: s.state, missing: s.missing };
  });
  /** Must this platform's installers carry a valid signature? */
  const signatures = Object.fromEntries(
    Object.keys(PLATFORMS).map((p) => [p, requirement.required && !unsigned.includes(p)])
  );
  return {
    ...requirement,
    scope,
    categories,
    signatures,
    errors,
    warnings,
    ok: errors.length === 0,
  };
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
    const mode = c.mode ? ` [${c.mode}]` : "";
    const detail = c.state === "complete" ? "" : ` (missing: ${c.missing.join(", ")})`;
    console.log(`  ${c.state.padEnd(8)} ${c.label}${mode}${detail}`);
  }
  for (const w of result.warnings) console.log(`::warning::${w}`);
  for (const e of result.errors) console.log(`::error::${e}`);

  if (env.GITHUB_OUTPUT) {
    appendFileSync(
      env.GITHUB_OUTPUT,
      `require_signing=${result.required}\n` +
        `require_windows_signature=${result.signatures.windows}\n` +
        `require_macos_signature=${result.signatures.macos}\n`
    );
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const rows = result.categories
      .map(
        (c) =>
          `| ${c.label} | ${c.mode && c.mode !== "default" ? c.mode : "-"} | ${c.state} | ${c.missing.join(", ") || "-"} |`
      )
      .join("\n");
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Release signing (${result.scope})\n\nSigning ${result.required ? "**required**" : "not required"}: ${result.reason}.\n\n| Category | Mode | State | Missing |\n|---|---|---|---|\n${rows}\n\n` +
        result.errors.map((e) => `- :x: ${e}\n`).join("") +
        result.warnings.map((w) => `- :warning: ${w}\n`).join("") +
        "\n"
    );
  }
  if (!result.ok) {
    console.log(
      `Release signing preflight FAILED (${result.errors.length} problem(s)). Add or fix the secrets and variables named above (RELEASE_GUIDE.md, section 1); nothing was built.`
    );
    return 1;
  }
  console.log("Release signing preflight passed.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2), process.env);
}
