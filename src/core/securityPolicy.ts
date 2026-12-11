import fs from "fs";
import path from "path";
import { normalizeCanonicalForIdentity } from "./registry";
import {
  ProjectIgnoreMatcher,
  defaultIgnoreCase,
  matcherForPatterns,
  type IgnoreMatcher,
} from "./gitignore";

/**
 * The one file-access security policy shared by every code path that finds, reads or
 * describes project files (ARCH2-03): the indexer's walk, the freshness walk, MCP file
 * arguments, `readIndexedSource` (search snippets and `kai_read_range`), code-mode path
 * hints, project rule files, and symbol signatures.
 *
 * Responsibilities, kept separate on purpose:
 *  - names:        what a file or directory name says about it (`isSensitiveFileName`,
 *                  `isSensitiveDirName`, `isExcludedDirName`).
 *  - paths:        whether a root-relative path may be indexed or read (`classifyRelPath`),
 *                  including links, whose RESOLVED target is judged too (`evaluateWalkEntry`,
 *                  `checkRequestedPath`).
 *  - reading:      opening a file so a link swapped in after the checks is caught
 *                  (`readVerifiedFile`).
 *  - content:      whether file content holds a high-confidence credential, so the whole
 *                  file is never indexed or read (`isSensitiveContent`).
 *  - redaction:    removing secret values from every text derived from file content that
 *                  is stored or returned: source lines (`kai_read_range`, snippets, context
 *                  excerpts), rule files, symbol signatures, import specifiers and error
 *                  messages (`redactSecrets`, `redactSecretsDetailed`).
 *
 * Every check fails closed: a path that cannot be resolved, classified or opened is
 * treated as not allowed, never as allowed.
 */

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/** Directories never indexed: dependencies, build output, caches, VCS and editor state. */
export const DEFAULT_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".svn",
  ".hg",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".turbo",
  ".cache",
  "vendor",
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  "env",
  ".idea",
  ".vscode",
  ".changeset",
]);

/**
 * Directories whose whole content is credentials or repository internals. Nothing under
 * them is ever read, by any path (a stricter tier than `DEFAULT_EXCLUDED_DIRS`, which is
 * about indexing noise). Compared without case on every platform.
 */
export const SENSITIVE_DIR_NAMES = new Set([
  ".git",
  ".svn",
  ".hg",
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".gcloud",
  ".password-store",
  ".terraform",
]);

/** File names that hold credentials, keys or certificates. Matched without case. */
const SENSITIVE_FILE_PATTERNS: readonly RegExp[] = [
  // `.env`, `.env.local`, `.env-prod`, `.env_local`, `.env~`, `.env.bak`, and `prod.env` /
  // `secrets.env`. A name like `.environment.ts` or `.envoy.yaml` is not one.
  /^\.env(?:[._~-].*)?$/i,
  /\.env$/i,
  /^\.envrc$/i,
  /^id_rsa(\..+)?$/i,
  /^id_ed25519(\..+)?$/i,
  /^id_ecdsa(\..+)?$/i,
  /^id_dsa(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.pfx$/i,
  /\.p12$/i,
  /\.pkcs12$/i,
  /\.p8$/i,
  /\.ppk$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /credentials\.json$/i,
  /^credentials$/i,
  /secrets?\.json$/i,
  /token\.json$/i,
  /service-account.*\.json$/i,
  /^client_secret.*\.json$/i,
  /^(?:secret|token|credential|api_key)s?\.(?:json|ya?ml|toml|txt|env)$/i,
  /\.tfstate(\.backup)?$/i,
  /\.tfvars(\.json)?$/i,
  /^kubeconfig$/i,
  /^[._]netrc$/i,
  /^\.npmrc$/i,
  /^\.pypirc$/i,
  /^\.dockercfg$/i,
  /^\.git-credentials$/i,
  /^\.pgpass$/i,
  /^\.htpasswd$/i,
  /^\.s3cfg$/i,
  /^\.boto$/i,
  /^\.my\.cnf$/i, // MySQL client password file
  /^\.(?:pg_service|mylogin)\.c(?:onf|nf)$/i,
  /^wp-config\.php$/i, // WordPress database password and salts
  /^\.htdigest$/i,
  /^\.vault[-_]pass(?:word)?(?:\.txt)?$/i, // Ansible vault password
  /^secrets?\.(?:ya?ml|toml|ini|txt|env|properties|xml|conf)$/i,
  /^credentials\.(?:ya?ml|toml|ini|txt|xml|csv)$/i,
];

/**
 * The name Windows opens for `name` (S3): without an NTFS stream suffix (`.env:x`,
 * `.env::$DATA` open `.env`'s data) and without trailing dots and spaces (`.env.` and
 * `.env ` open `.env`). Names are judged in this form too, on every platform, so a name
 * that would open a credential file on Windows is refused wherever it is seen.
 */
export function windowsNameForm(name: string): string {
  const colon = name.indexOf(":");
  let end = colon > 0 ? colon : name.length;
  while (end > 0 && (name[end - 1] === "." || name[end - 1] === " ")) end--;
  return end > 0 ? name.slice(0, end) : name;
}

/** `name`, and its Windows form when that differs. */
function nameForms(name: string): string[] {
  const win = windowsNameForm(name);
  return win === name ? [name] : [name, win];
}

/** True when a file NAME (not a path) marks credentials, keys or certificates. */
export function isSensitiveFileName(name: string): boolean {
  for (const form of nameForms(name)) {
    for (const pattern of SENSITIVE_FILE_PATTERNS) {
      if (pattern.test(form)) return true;
    }
  }
  return false;
}

/** True when a directory name marks a credential store or repository internals. */
export function isSensitiveDirName(name: string): boolean {
  return nameForms(name).some((form) => SENSITIVE_DIR_NAMES.has(form.toLowerCase()));
}

const foldsCase = (platform: string): boolean => platform === "win32" || platform === "darwin";

/**
 * True when the indexer never descends into a directory of this name: the default
 * exclusions (compared without case where the filesystem ignores case, so
 * `Node_Modules` on Windows is `node_modules`), and every hidden (dot) directory.
 */
export function isExcludedDirName(name: string, platform: string = process.platform): boolean {
  if (name.startsWith(".") && name !== "." && name !== "..") return true;
  return nameForms(name).some(
    (form) =>
      DEFAULT_EXCLUDED_DIRS.has(form) ||
      (foldsCase(platform) && DEFAULT_EXCLUDED_DIRS.has(form.toLowerCase()))
  );
}

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Normalize separators so `src\a.ts` and `src/a.ts` are judged alike. */
export function toPosixRel(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Whether root-relative `relPath` (a file, or a directory when it ends in `/`), or any
 * directory above it, is excluded by the gitignore-format `patterns` (REL2-05).
 *
 * Kept for callers that hold a plain pattern list; the walks use a
 * `ProjectIgnoreMatcher` (`./gitignore`), which also reads nested ignore files. The
 * patterns are compiled once per distinct list, with full gitignore semantics
 * (negation, `dir/`, anchoring, `*` never crossing `/`, `**`, `?`, `[...]`, escapes).
 * `fileName` is accepted for compatibility; the path alone decides. Paths are normalized
 * to forward slashes, so `src\a.ts` and `src/a.ts` are judged alike.
 */
export function matchesIgnorePattern(
  relPath: string,
  _fileName: string,
  patterns: readonly string[]
): boolean {
  if (patterns.length === 0) return false;
  const rel = toPosixRel(relPath);
  const kind = rel.endsWith("/") ? "dir" : "file";
  return matcherForPatterns(patterns).ignoresPath(rel, kind);
}

/** The matcher a caller asked for: an explicit one, else one for its pattern list (or none). */
function ignoreMatcherOf(
  matcher: IgnoreMatcher | undefined,
  patterns: readonly string[] | undefined,
  platform: string
): IgnoreMatcher | null {
  if (matcher) return matcher;
  if (patterns && patterns.length > 0) {
    return matcherForPatterns(patterns, defaultIgnoreCase(platform));
  }
  return null;
}

/** Why a path was refused. */
export type DenyReason =
  | "invalid" // malformed, absolute, or contains `..`
  | "sensitive" // credential file, or inside a credential / VCS directory
  | "excluded" // inside (or is) an excluded or hidden directory
  | "ignored" // matched by .gitignore / .ignore / caller exclude patterns
  | "outside_root" // resolves outside the project root
  | "unresolvable"; // could not be resolved or inspected (fails closed)

export type PathVerdict = { allowed: true } | { allowed: false; reason: DenyReason };

const ALLOW: PathVerdict = { allowed: true };
const deny = (reason: DenyReason): PathVerdict => ({ allowed: false, reason });

export interface ClassifyOptions {
  /** The project's ignore rules (nested `.gitignore` files included), applied to every prefix. */
  ignore?: IgnoreMatcher;
  /** Root-level gitignore-format patterns, when no `ignore` matcher is given. */
  ignorePatterns?: readonly string[];
  platform?: string;
}

/**
 * Judge a project-relative path segment by segment: every directory on the way and the
 * final entry. `kind` says whether the final entry is a file or a directory. An empty
 * path is the project root itself (allowed).
 */
export function classifyRelPath(
  rel: string,
  kind: "file" | "dir",
  opts: ClassifyOptions = {}
): PathVerdict {
  const platform = opts.platform ?? process.platform;
  const segments = toPosixRel(rel)
    .split("/")
    .filter((s) => s !== "" && s !== ".");
  if (segments.includes("..")) return deny("invalid");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const last = i === segments.length - 1;
    if (!last || kind === "dir") {
      if (isSensitiveDirName(seg)) return deny("sensitive");
    }
    if (last && kind === "file" && isSensitiveFileName(seg)) return deny("sensitive");
  }
  for (let i = 0; i < segments.length; i++) {
    const last = i === segments.length - 1;
    if ((!last || kind === "dir") && isExcludedDirName(segments[i], platform)) {
      return deny("excluded");
    }
  }
  const matcher = ignoreMatcherOf(opts.ignore, opts.ignorePatterns, platform);
  if (matcher && segments.length > 0 && matcher.ignoresPath(segments.join("/"), kind)) {
    return deny("ignored");
  }
  return ALLOW;
}

/** `p` with the Windows long-path prefix removed and forward slashes. */
function forwardSlashes(p: string): string {
  let s = p;
  if (s.startsWith("\\\\?\\UNC\\")) s = "\\\\" + s.slice(8);
  else if (s.startsWith("\\\\?\\")) s = s.slice(4);
  s = s.replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/**
 * The root-relative POSIX path of an ALREADY CANONICAL path, or null when it is not
 * inside `canonicalRoot`. Case is compared the way the filesystem does (folded on
 * Windows and macOS); the returned path keeps the on-disk spelling.
 */
export function relativeWithinRoot(
  canonicalRoot: string,
  canonical: string,
  platform: string = process.platform
): string | null {
  const normRoot = normalizeCanonicalForIdentity(canonicalRoot, platform);
  const normTarget = normalizeCanonicalForIdentity(canonical, platform);
  if (normTarget === normRoot) return "";
  if (!normTarget.startsWith(normRoot === "/" ? "/" : normRoot + "/")) return null;
  const fwdRoot = forwardSlashes(canonicalRoot);
  const fwd = forwardSlashes(canonical);
  return fwd.slice(fwdRoot === "/" ? 1 : fwdRoot.length + 1);
}

export interface WalkEntry {
  canonicalRoot: string;
  /** Root-relative POSIX path the walk reached the entry by (may run through links). */
  relPath: string;
  name: string;
  /** The entry itself is a symlink (a Windows junction counts as one). */
  isSymlink: boolean;
  /** Real path of the entry: the link's resolved target, or the entry's own path. */
  canonical: string;
  kind: "file" | "dir";
  /** The walk's ignore rules (nested `.gitignore` files included). */
  ignore?: IgnoreMatcher;
  /** Root-level gitignore-format patterns, when no `ignore` matcher is given. */
  ignorePatterns?: readonly string[];
  platform?: string;
}

/**
 * May the walk index this file / descend into this directory (SEC2-02)?
 *
 * The visible path is judged by its own name (its parents were judged when the walk
 * entered them). A link is judged a second time by where it RESOLVES: the target must be
 * inside the project and its whole root-relative path must pass `classifyRelPath`, so
 * `docs -> .git`, `lib -> node_modules/pkg`, `cfg.txt -> .git/config`,
 * `notes.txt -> secrets/.env` or `x -> ignored/dir` cannot bring excluded content in
 * under an innocent name. Links that chain through other links are resolved in full by
 * `realpath`, so the final target is what is judged.
 *
 * An entry INSIDE a followed directory link is judged by where it really is as well (S4):
 * with `cfg -> config` and `config/local.yaml` in `.gitignore`, `cfg/local.yaml` is the
 * ignored file under another name. Its real root-relative path (from `canonical`) differs
 * from the path the walk reached it by, so that path is judged in full, ignore rules
 * included.
 */
export function evaluateWalkEntry(e: WalkEntry): PathVerdict {
  const platform = e.platform ?? process.platform;
  if (e.kind === "dir") {
    if (isSensitiveDirName(e.name)) return deny("sensitive");
    if (isExcludedDirName(e.name, platform)) return deny("excluded");
  } else if (isSensitiveFileName(e.name)) {
    return deny("sensitive");
  }
  const matcher = ignoreMatcherOf(e.ignore, e.ignorePatterns, platform);
  const visibleRel = toPosixRel(e.relPath);
  // The directories above the entry were decided (and memoized) when the walk entered them.
  if (matcher?.ignoresPath(visibleRel, e.kind)) return deny("ignored");
  const targetRel = relativeWithinRoot(e.canonicalRoot, e.canonical, platform);
  if (targetRel === null) return deny("outside_root");
  if (e.isSymlink || targetRel !== visibleRel) {
    return classifyRelPath(targetRel, e.kind, { ignore: matcher ?? undefined, platform });
  }
  return ALLOW;
}

/**
 * The verdict for a resolved root-relative path that differs from the path a caller asked
 * for or indexed (it was reached through a link): the full policy, with the project's own
 * ignore files (every level of the resolved path) as the walk would apply them (S4).
 */
export function classifyResolvedRelPath(
  canonicalRoot: string,
  targetRel: string,
  kind: "file" | "dir",
  platform: string = process.platform
): PathVerdict {
  return classifyRelPath(targetRel, kind, {
    ignore: new ProjectIgnoreMatcher(canonicalRoot, { platform }),
    platform,
  });
}

export type RequestedPathCheck =
  { ok: true; rel: string; canonical: string | null } | { ok: false; reason: DenyReason };

/**
 * Validate a project-relative path that came from outside (an MCP tool argument, a
 * code-mode hint): no traversal, absolute or UNC forms, or null bytes; the path as
 * written and the place it resolves to must both pass `classifyRelPath` and stay inside
 * the project (where it resolves somewhere else, through a link, with the project's ignore
 * rules too, S4). `canonical` is null when nothing exists at the path yet (`allowMissing`).
 *
 * Refused as malformed (S3): a `:` in any part (an NTFS stream, `.env::$DATA` or `.env:x`,
 * opens `.env`'s data; a drive prefix is refused above), and on Windows a part ending in a
 * dot or a space (`.env.` opens `.env`).
 */
export function checkRequestedPath(
  raw: string,
  canonicalRoot: string,
  opts: { allowMissing?: boolean; platform?: string } = {}
): RequestedPathCheck {
  const platform = opts.platform ?? process.platform;
  const rawRel = raw.trim().slice(0, 1024);
  const rel = toPosixRel(rawRel);
  if (
    !rel ||
    rel.includes("\0") ||
    rel.split("/").includes("..") ||
    rel.startsWith("/") ||
    path.isAbsolute(rawRel) ||
    /^[a-zA-Z]:/.test(rel)
  ) {
    return { ok: false, reason: "invalid" };
  }
  for (const seg of rel.split("/")) {
    if (seg.includes(":")) return { ok: false, reason: "invalid" };
    if (
      platform === "win32" &&
      seg !== "." &&
      seg !== ".." &&
      (seg.endsWith(".") || seg.endsWith(" "))
    ) {
      return { ok: false, reason: "invalid" };
    }
  }
  const visible = classifyRelPath(rel, "file", { platform });
  if (!visible.allowed) return { ok: false, reason: visible.reason };

  let canonical: string;
  try {
    canonical = fs.realpathSync(path.join(canonicalRoot, rel));
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (opts.allowMissing && (code === "ENOENT" || code === "ENOTDIR")) {
      return { ok: true, rel, canonical: null };
    }
    return { ok: false, reason: "unresolvable" };
  }
  const targetRel = relativeWithinRoot(canonicalRoot, canonical, platform);
  if (targetRel === null) return { ok: false, reason: "outside_root" };
  const resolved =
    toPosixRel(targetRel) ===
    rel
      .split("/")
      .filter((s) => s !== "" && s !== ".")
      .join("/")
      ? classifyRelPath(targetRel, "file", { platform })
      : classifyResolvedRelPath(canonicalRoot, targetRel, "file", platform);
  if (!resolved.allowed) return { ok: false, reason: resolved.reason };
  return { ok: true, rel, canonical };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

// The reader lives in its own module (the ignore-file reader uses it too); see there.
export { readVerifiedFile, type VerifiedRead, type VerifiedReadOptions } from "./verifiedRead";

// ---------------------------------------------------------------------------
// Content: credential detection
// ---------------------------------------------------------------------------

/**
 * Marks a value as an obvious placeholder rather than a credential: the
 * documented example keys (`...EXAMPLE`), `xxxxxxxxxxxx`, `<redacted>`, or a
 * run of the alphabet or digits. These words and runs are long enough that a
 * real, randomly generated key practically never contains one (a 7-character
 * run from a 62-letter alphabet appears in about 1 of 10^11 keys), so skipping
 * them lets documentation and test fixtures be indexed without letting a real
 * key through.
 */
const PLACEHOLDER_MARKER =
  /example|EXAMPLE|Example|placeholder|PLACEHOLDER|dummy|DUMMY|redacted|REDACTED|x{12,}|X{12,}|\*{8,}|abcdefg|ABCDEFG|1234567|0123456/;

/** Characters a token continues with after its prefix (no `=`, `.`, `/`: names never leak in). */
const TOKEN_TAIL = /[A-Za-z0-9_-]/;

/** True when the value is an obvious placeholder (see `PLACEHOLDER_MARKER`). */
export function isPlaceholderSecret(value: string): boolean {
  return PLACEHOLDER_MARKER.test(value);
}

/**
 * True when `pattern` matches somewhere in `content` with a value that is not
 * a placeholder. Each match is extended forward over the rest of its token
 * (a pattern that matches only a prefix, like the Slack one), and only the token itself
 * is judged, never the variable name before it.
 */
export function hasRealSecretMatch(content: string, pattern: RegExp): boolean {
  const flags = pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g";
  const re = new RegExp(pattern.source, flags);
  for (const m of content.matchAll(re)) {
    const begin = m.index ?? 0;
    let end = begin + m[0].length;
    const limit = Math.min(content.length, end + 512);
    while (end < limit && TOKEN_TAIL.test(content[end])) end++;
    if (!isPlaceholderSecret(content.slice(begin, end))) return true;
  }
  return false;
}

/**
 * True when a private-key header is followed by a body that is not a
 * placeholder (the body runs to the matching END line, or 8 KB).
 */
export function hasRealPrivateKey(content: string, header: string): boolean {
  let from = 0;
  for (;;) {
    const at = content.indexOf(header, from);
    if (at < 0) return false;
    const bodyStart = at + header.length;
    const endAt = content.indexOf("-----" + "END ", bodyStart);
    const body = content.slice(bodyStart, endAt < 0 ? bodyStart + 8192 : endAt);
    if (!isPlaceholderSecret(body)) return true;
    from = bodyStart;
  }
}

// Key headers and the AWS setting name are assembled at runtime so this source file does
// not contain the literals it searches for, and stays indexable and readable itself.
const PK_OPEN = "-----" + "BEGIN ";
const PRIVATE_KEY_KINDS = ["RSA ", "DSA ", "EC ", "OPENSSH ", "ENCRYPTED ", "PGP ", ""];
const AWS_SECRET_KEY_NAME = new RegExp("aws_secret_access_" + "key", "i");

/** High-confidence token shapes. A file containing a real one is never indexed or read. */
const SECRET_TOKEN_PATTERNS: readonly RegExp[] = [
  /(?:AKIA|ASIA)[0-9A-Z]{16}/, // AWS access key id
  /xox[abprs]-/, // Slack tokens
  /ghp_[A-Za-z0-9]{30,}/, // GitHub PAT
  /\b(?:gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/, // GitHub OAuth / app tokens
  /\bglpat-[A-Za-z0-9_-]{16,}/, // GitLab PAT
  /github_pat_[A-Za-z0-9_]{50,}/, // GitHub fine-grained PAT
  /sk-ant-[A-Za-z0-9_-]{20,}/, // Anthropic API key
  // OpenAI API key. The leading lookbehind keeps the prefix a real token
  // start: without it any long kebab-case word ending in "sk" (e.g.
  // "task-management-and-scheduling-service-config") matched and silently
  // dropped the whole file. Keys such as `sk-proj-...`, `"sk-..."` and
  // `KEY=sk-...` still match because they are not preceded by a word char.
  /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{32,}/,
  /gsk_[A-Za-z0-9]{20,}/, // Groq API key
  /(?<![A-Za-z0-9])[sr]k_live_[A-Za-z0-9]{20,}/, // Stripe live keys
  /AIza[0-9A-Za-z_-]{35}/, // Google API key
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{36}/, // npm access token
];

/** A long quoted value assigned to a key-like name: only the value is judged. */
const ASSIGNED_KEY_VALUE =
  /(?:api[_-]?key|secret[_-]?key|auth[_-]?token)\s*[:=]\s*['"]([a-zA-Z0-9_\-.]{20,})['"]/gi;

/**
 * Best-effort detection of high-confidence secret material inside file content (SEC2-04).
 * Filename filtering alone is insufficient: an `app.ts` containing an AWS key would
 * otherwise be indexed and exfiltrated via snippets. Obvious placeholders (see
 * `isPlaceholderSecret`) do not count. True means the content must not be indexed,
 * read, or returned. The indexer and every reader use this one detector, so a file the
 * reader would refuse is never indexed either.
 */
export function isSensitiveContent(content: string): boolean {
  for (const kind of PRIVATE_KEY_KINDS) {
    if (hasRealPrivateKey(content, PK_OPEN + kind + "PRIVATE KEY-----")) return true;
  }
  if (hasRealPrivateKey(content, PK_OPEN + "PGP PRIVATE KEY BLOCK-----")) return true;
  // A setting name, not a value: always counts.
  if (AWS_SECRET_KEY_NAME.test(content)) return true;
  for (const pattern of SECRET_TOKEN_PATTERNS) {
    if (hasRealSecretMatch(content, pattern)) return true;
  }
  for (const m of content.matchAll(ASSIGNED_KEY_VALUE)) {
    if (!isPlaceholderSecret(m[1])) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Redaction (every text derived from file content that is stored or returned)
// ---------------------------------------------------------------------------

/** What a removed secret value is replaced with. Itself a placeholder, so redaction is idempotent. */
export const REDACTED = "<redacted>";

/** A value to remove: `[start, end)` of the input text. */
interface Span {
  start: number;
  end: number;
}

/*
 * Linear time (SEC: a 512 KB line of `sk-sk-sk-...` used to take minutes). Every pattern
 * below is a literal prefix (with at most a one-character look-behind) followed by ONE
 * greedy character class and nothing that can fail after it, so an attempt either succeeds
 * and consumes its run or fails within the minimum length. Conditions that would need a
 * look-ahead (a digit somewhere in the token, the three parts of a JWT) are checked on the
 * match instead (`accept`). Scans that a regular expression cannot keep linear (URL
 * credentials, private-key blocks, assignments) are written out by hand.
 */

/** A JWT: `header.payload[.signature]`, both of the first parts base64url JSON. */
function isJwtShape(token: string): boolean {
  const parts = token.split(".");
  return parts.length >= 2 && parts[0].length >= 11 && /^eyJ.{8}/.test(parts[1]);
}

/**
 * Token shapes removed wherever they appear. Minimum lengths are lower than detection's
 * because a signature is cut at a length limit and a cut-off token must still go.
 */
const REDACT_TOKENS: ReadonlyArray<{ re: RegExp; accept?: (token: string) => boolean }> = [
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{8,}/g, accept: (t) => /\d/.test(t.slice(4)) }, // AWS key id
  { re: /xox[abprs]-[A-Za-z0-9-]{6,}/g }, // Slack
  { re: /\bgh[pousr]_[A-Za-z0-9_]{8,}/g }, // GitHub
  { re: /\bgithub_pat_[A-Za-z0-9_]{8,}/g },
  { re: /\bglpat-[A-Za-z0-9_-]{8,}/g }, // GitLab
  { re: /sk-ant-[A-Za-z0-9_-]{8,}/g }, // Anthropic
  { re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{20,}/g, accept: (t) => /\d/.test(t) }, // OpenAI
  { re: /\bgsk_[A-Za-z0-9]{8,}/g }, // Groq
  { re: /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{8,}/g }, // Stripe secret / restricted
  { re: /AIza[0-9A-Za-z_-]{20,}/g }, // Google
  { re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{20,}/g }, // npm
  // Hugging Face; a lower-case word such as `hf_tokenizerconfiguration` is not a token.
  { re: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{20,}/g, accept: (t) => /[0-9A-Z]/.test(t.slice(3)) },
  { re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g }, // SendGrid
  { re: /\beyJ[A-Za-z0-9_.-]{16,}/g, accept: isJwtShape }, // JWT
];

/**
 * `<prefix><value>`: only the value (group 1) is removed. `Bearer` and other
 * `Authorization` schemes, Azure connection-string keys, `Password=` inside a connection
 * string (after `;`, a quote or a backtick), secret query parameters, and the secret path of
 * Slack and Discord webhook URLs.
 */
const REDACT_PREFIXED: readonly RegExp[] = [
  /\bBearer[ \t]+([A-Za-z0-9._~+/-]{16,}=*)/g,
  /\bAuthorization["']?[ \t]*[:=][ \t]*["']?(?:Basic|Token|Digest)[ \t]+([A-Za-z0-9._~+/-]{8,}=*)/gi,
  /\b(?:AccountKey|SharedAccessKey|SharedAccessSignature|SharedSecret)[ \t]*=[ \t]*([^;'"`\s]{4,})/gi,
  /[;"'`][ \t]*(?:Password|Passwd|Pwd)[ \t]*=[ \t]*([^;'"`\s]+)/gi,
  /[?&](?:sig|signature|access_token|refresh_token|id_token|api_key|apikey|client_secret|password)=([^&#\s'"`<>]{8,})/gi,
  /hooks\.slack\.com\/(?:services|workflows|triggers)\/([A-Za-z0-9_/-]{8,})/g,
  /discord(?:app)?\.com\/api\/webhooks\/([A-Za-z0-9_/-]{8,})/g,
];

const PK_CLOSE = "-----" + "END ";
/** What follows `-----BEGIN ` in a private-key header: `RSA PRIVATE KEY-----`, `PGP PRIVATE KEY BLOCK-----`. */
const PRIVATE_KEY_HEADER_TAIL = /^[A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/;

/** Last words of a name that holds a secret value (`DB_PASSWORD`, `githubToken`, `api_key`). */
const SECRET_NOUNS = new Set([
  "password",
  "passwd",
  "pwd",
  "pass",
  "passphrase",
  "secret",
  "secrets",
  "token",
  "tokens",
  "credential",
  "credentials",
  "apikey",
  "secretkey",
  "accesskey",
  "privatekey",
  "clientsecret",
  "authtoken",
  "accesstoken",
  "refreshtoken",
  "dsn",
  "pat",
]);

/** `<word> key` pairs that name a secret (`apiKey`, `SIGNING_KEY`, `private-key`). */
const SECRET_KEY_QUALIFIERS = new Set([
  "api",
  "access",
  "secret",
  "private",
  "signing",
  "encryption",
  "master",
  "auth",
  "client",
  "app",
  "license",
  "service",
  "account",
  "subscription",
  "storage",
  "webhook",
  "shared",
  "hmac",
  "jwt",
  "session",
  "consumer",
]);

/** Split an identifier into lower-case words: `dbPassword` / `DB_PASSWORD` / `db-password`. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

/** True when a variable / property / parameter name says its value is a secret. */
export function isSecretName(name: string): boolean {
  const words = nameWords(name);
  if (words.length === 0) return false;
  const last = words[words.length - 1];
  if (SECRET_NOUNS.has(last)) return true;
  if (words.length >= 2) {
    const prev = words[words.length - 2];
    if (last === "key" && SECRET_KEY_QUALIFIERS.has(prev)) return true;
    if (last === "string" && prev === "connection") return true;
  }
  return false;
}

/** A value that names where a secret comes from instead of holding it (`${TOKEN}`, `%s`, `<your key>`). */
function isTemplateValue(value: string): boolean {
  return /^\s*(?:\$|%|\{\{|<|\{[A-Za-z_])/.test(value);
}

// --- token shapes, prefixed values, URLs, key blocks -------------------------------

/** Text without one of these cannot hold a `REDACT_TOKENS` shape (one scan instead of fourteen). */
const TOKEN_PREFIXES =
  /AKIA|ASIA|xox[abprs]-|gh[pousr]_|github_pat_|glpat-|sk-|[sr]k_|gsk_|AIza|npm_|hf_|SG\.|eyJ/;
/** Likewise for `REDACT_PREFIXED`. */
const VALUE_PREFIXES =
  /Bearer|Authorization|AccountKey|SharedAccess|SharedSecret|Passw|Pwd|[?&]\w+=|hooks\.slack|discord/i;

function tokenSpans(text: string, spans: Span[]): void {
  if (!TOKEN_PREFIXES.test(text)) return;
  for (const { re, accept } of REDACT_TOKENS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const start = m.index ?? 0;
      let token = m[0];
      while (token.endsWith(".")) token = token.slice(0, -1); // a sentence's full stop
      if (isPlaceholderSecret(token) || (accept && !accept(token))) continue;
      spans.push({ start, end: start + token.length });
    }
  }
}

function prefixedSpans(text: string, spans: Span[]): void {
  if (!VALUE_PREFIXES.test(text)) return;
  for (const re of REDACT_PREFIXED) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const value = m[1];
      if (isPlaceholderSecret(value) || isTemplateValue(value)) continue;
      const end = (m.index ?? 0) + m[0].length;
      spans.push({ start: end - value.length, end });
    }
  }
}

/** `scheme://user:password@host` (or `redis://:password@host`): the password part. */
function urlCredentialSpans(text: string, spans: Span[]): void {
  let from = 0;
  for (;;) {
    const at = text.indexOf("://", from);
    if (at < 0) return;
    from = at + 3;
    let s = at;
    while (s > 0 && at - s < 32 && /[A-Za-z0-9+.-]/.test(text[s - 1])) s--;
    if (s === at || !/[A-Za-z]/.test(text[s])) continue;
    // The user information ends at `@`; it holds no `/`, whitespace or quote. The scan
    // stops at the next `/`, so it never re-reads what the next `://` will scan.
    let colon = -1;
    let e = from;
    while (e < text.length && e - from < 1024) {
      const c = text[e];
      if (c === "@" || c === "/" || c === "'" || c === '"' || c === "`" || /\s/.test(c)) break;
      if (c === ":" && colon < 0) colon = e;
      e++;
    }
    if (text[e] !== "@" || colon < 0 || colon + 1 === e) continue;
    const pass = text.slice(colon + 1, e);
    if (!isPlaceholderSecret(pass) && !isTemplateValue(pass)) {
      spans.push({ start: colon + 1, end: e });
    }
    from = e + 1;
  }
}

/** The body of every private-key block (to its END line, or to the end of the text). */
function privateKeySpans(text: string, spans: Span[]): void {
  let from = 0;
  for (;;) {
    const at = text.indexOf(PK_OPEN, from);
    if (at < 0) return;
    const afterOpen = at + PK_OPEN.length;
    const head = PRIVATE_KEY_HEADER_TAIL.exec(text.slice(afterOpen, afterOpen + 64));
    if (!head) {
      from = afterOpen;
      continue;
    }
    const bodyStart = afterOpen + head[0].length;
    const endAt = text.indexOf(PK_CLOSE, bodyStart);
    const bodyEnd = endAt < 0 ? text.length : endAt;
    if (bodyEnd > bodyStart && !isPlaceholderSecret(text.slice(bodyStart, bodyEnd))) {
      spans.push({ start: bodyStart, end: bodyEnd });
    }
    if (endAt < 0) return;
    from = endAt + PK_CLOSE.length;
  }
}

// --- string literals assigned to a secret name ----------------------------------------

const isBlank = (c: string | undefined): boolean => c === " " || c === "\t";
const NAME_CHAR = /[A-Za-z0-9_$-]/;
/** Characters a type annotation between `name:` and `=` may hold. */
const TYPE_CHAR = /[^=;,"'`(){}\n]/;

/** The identifier that ends at `end` (exclusive), at most 120 characters, or null. */
function nameEndingAt(text: string, end: number): string | null {
  let k = end;
  while (k > 0 && end - k < 120 && NAME_CHAR.test(text[k - 1])) k--;
  while (k < end && !/[A-Za-z_$]/.test(text[k])) k++;
  return k < end ? text.slice(k, end) : null;
}

/** True when the name before `at` (skipping blanks and one closing quote) is a secret name. */
function secretNameBefore(text: string, at: number): boolean {
  let j = at;
  while (j > 0 && isBlank(text[j - 1])) j--;
  if (j > 0 && (text[j - 1] === '"' || text[j - 1] === "'")) j--;
  const name = nameEndingAt(text, j);
  return name !== null && isSecretName(name);
}

/**
 * Whether the literal opening at `quoteAt` is assigned to a secret-named target:
 * `NAME = "`, `name: T = "`, `"name": "`, `name := "`, `'name' => '`, `NAME = &"`.
 * Comparisons (`==`, `!=`, `<=`) and compound assignments are not assignments. Reads at
 * most ~200 characters back, so the whole scan stays linear.
 */
function assignedToSecretName(text: string, quoteAt: number): boolean {
  let j = quoteAt;
  while (j > 0 && isBlank(text[j - 1])) j--;
  if (j > 0 && text[j - 1] === "&") {
    j--;
    while (j > 0 && isBlank(text[j - 1])) j--;
  }
  if (j >= 2 && text[j - 1] === ">" && text[j - 2] === "=") {
    j -= 2;
  } else if (j >= 1 && text[j - 1] === "=") {
    j--;
    if (j > 0 && text[j - 1] === ":") j--;
    else if (j > 0 && /[=!<>+\-*/%&|^?]/.test(text[j - 1])) return false;
  } else if (j >= 1 && text[j - 1] === ":") {
    j--;
  } else {
    return false;
  }
  if (secretNameBefore(text, j)) return true;
  // `name: Type = "..."`: the name before a `:` of the annotation.
  for (let k = j - 1; k >= 0 && j - k <= 60 && TYPE_CHAR.test(text[k]); k--) {
    if (text[k] === ":" && secretNameBefore(text, k)) return true;
  }
  return false;
}

/**
 * Every string literal assigned to a secret-named target. `"` and `'` literals end at a
 * newline; template literals may span lines. A literal cut off by the end of the text (a
 * truncated signature) is still judged.
 */
function assignedLiteralSpans(text: string, spans: Span[]): void {
  let i = 0;
  while (i < text.length) {
    const q = text[i];
    if (q !== '"' && q !== "'" && q !== "`") {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < text.length) {
      const c = text[j];
      if (c === "\\") {
        j += 2;
        continue;
      }
      if (c === q || (c === "\n" && q !== "`")) break;
      j++;
    }
    const end = Math.min(j, text.length);
    const closed = end < text.length && text[end] === q;
    if (end > i + 1 && assignedToSecretName(text, i)) {
      const value = text.slice(i + 1, end);
      if (!isPlaceholderSecret(value) && !isTemplateValue(value)) {
        spans.push({ start: i + 1, end });
      }
    }
    i = closed ? end + 1 : Math.max(end, i + 1);
  }
}

// --- unquoted values: `.env`, YAML, INI, .properties, shell, XML -----------------------

/** How unquoted `key: value` / `key = value` text is read. */
type TextKind = "config" | "doc" | "code";

const CONFIG_EXTENSIONS = new Set([
  "ini",
  "cfg",
  "conf",
  "cnf",
  "properties",
  "yaml",
  "yml",
  "toml",
  "env",
  "envrc",
  "sh",
  "bash",
  "zsh",
  "ksh",
  "ps1",
  "psm1",
  "bat",
  "cmd",
  "mk",
  "service",
]);
const DOC_EXTENSIONS = new Set(["md", "mdx", "markdown", "rst", "txt", "adoc", "org"]);

/** Configuration (every `key: value` line is data), documentation, or code. */
function textKindOf(filePath: string | undefined): TextKind {
  if (!filePath) return "code";
  const name = (toPosixRel(filePath).split("/").pop() ?? "").toLowerCase();
  if (/^(?:docker|container|make|gnumake|proc)file(?:\..*)?$/.test(name)) return "config";
  if (name.startsWith(".env") || name.endsWith(".env")) return "config";
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1) : "";
  if (CONFIG_EXTENSIONS.has(ext)) return "config";
  if (DOC_EXTENSIONS.has(ext)) return "doc";
  return "code";
}

/** Values that are settings or type names, never secrets (`id-token: write`, `token: string`). */
const NON_SECRET_VALUES = new Set([
  "true",
  "false",
  "yes",
  "no",
  "on",
  "off",
  "null",
  "nil",
  "none",
  "undefined",
  "read",
  "write",
  "required",
  "optional",
  "enabled",
  "disabled",
  "auto",
  "inherit",
  "default",
  "string",
  "str",
  "number",
  "int",
  "integer",
  "bool",
  "boolean",
  "bytes",
  "object",
  "array",
  "any",
  "unknown",
  "secret",
  "text",
]);

/** A value that reads as an expression or a type in code: `process.env.X`, `getPw()`, `Option<String>`. */
const CODE_EXPRESSION = /^[A-Za-z_$@][\w$@]*(?:(?:\.|::|->|\?\.)[A-Za-z_$][\w$]*)*(?:[(<[!?].*)?$/;

/**
 * Whether an unquoted value (trimmed) can be a secret. In configuration every other value
 * is; in documentation only a single word; in code only a word that cannot be an
 * expression or a type and mixes letters with digits or symbols.
 */
function isPlausibleUnquotedSecret(value: string, kind: TextKind | "env"): boolean {
  if (value.length === 0 || /^["'`[{(|>*&!#,;]/.test(value)) return false;
  if (isTemplateValue(value) || isPlaceholderSecret(value)) return false;
  if (NON_SECRET_VALUES.has(value.toLowerCase()) || /^[-+]?\d+(?:\.\d+)?$/.test(value)) {
    return false;
  }
  if (kind === "config") return true;
  if (/\s/.test(value)) return false;
  if (kind === "doc") return true;
  if (kind === "env")
    return !/[([]/.test(value) && !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value);
  if (value.length < 8 || CODE_EXPRESSION.test(value)) return false;
  return /[A-Za-z]/.test(value) && /[^A-Za-z]/.test(value);
}

/** `key = value` / `key: value` at the start of a line (`export`, `ENV`, a YAML `- ` allowed). */
const LINE_ASSIGNMENT =
  /^([ \t]*(?:-[ \t]+)?(?:(?:export|set|ENV|ARG)[ \t]+)?["']?)([A-Za-z_][\w.-]*)(["']?[ \t]*)(:=|=|:)([ \t]*)/;
/** `NAME=value` anywhere (a shell command line, a `docker run -e`, a README). */
const ENV_ASSIGNMENT = /(?<![\w$.-])([A-Z][A-Z0-9_]*)=([^\s'"`;&|<>]+)/g;
/** `<password>value</password>` (XML configuration). */
const XML_ELEMENT = /<([A-Za-z_][\w.:-]{0,60})>([^<\n]{1,512})<\/\1>/g;

/** End of a configuration value: before an inline comment (` # ...`, ` ; ...`). */
function configValueEnd(line: string, from: number): number {
  const m = /[ \t][#;]/.exec(line.slice(from));
  return m ? from + m.index : line.length;
}

function unquotedSpans(text: string, kind: TextKind, spans: Span[]): void {
  let lineStart = 0;
  while (lineStart <= text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? text.length : nl;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");
    const m = LINE_ASSIGNMENT.exec(line);
    if (m && isSecretName(m[2])) {
      const envStyle = m[4] === "=" && m[3] === "" && /^[A-Z][A-Z0-9_]*$/.test(m[2]);
      const valueKind = kind === "config" ? "config" : envStyle ? "env" : kind;
      const from = m[0].length;
      let to = valueKind === "code" ? line.length : configValueEnd(line, from);
      while (to > from && /[\s,;]/.test(line[to - 1])) to--;
      const value = line.slice(from, to);
      if (isPlausibleUnquotedSecret(value, valueKind)) {
        spans.push({ start: lineStart + from, end: lineStart + to });
      }
    }
    if (nl < 0) break;
    lineStart = nl + 1;
  }
  ENV_ASSIGNMENT.lastIndex = 0;
  for (const m of text.matchAll(ENV_ASSIGNMENT)) {
    if (!isSecretName(m[1]) || !isPlausibleUnquotedSecret(m[2], kind === "config" ? kind : "env")) {
      continue;
    }
    const end = (m.index ?? 0) + m[0].length;
    spans.push({ start: end - m[2].length, end });
  }
  XML_ELEMENT.lastIndex = 0;
  for (const m of text.matchAll(XML_ELEMENT)) {
    const value = m[2].trim();
    if (!isSecretName(m[1]) || !isPlausibleUnquotedSecret(value, "config")) continue;
    const start = (m.index ?? 0) + m[1].length + 2 + m[2].indexOf(value);
    spans.push({ start, end: start + value.length });
  }
}

// --- putting it together ---------------------------------------------------------------

export interface RedactOptions {
  /**
   * Root-relative path of the file the text comes from. It decides how unquoted
   * `key: value` lines are read: in configuration (`.yaml`, `.ini`, `.properties`, `.env`,
   * shell scripts, Dockerfiles) every value of a secret-named key goes; in code only a
   * value that cannot be an expression or a type. Without a path the text is read as code.
   */
  path?: string;
}

export interface RedactionResult {
  text: string;
  /** How many values were replaced with `REDACTED`. */
  redactions: number;
  /** 1-based line numbers of the text on which a value was replaced, ascending, no repeats. */
  lines: number[];
}

/** Replace the merged spans; every newline inside a span is kept, so line numbers stay right. */
function applySpans(text: string, spans: Span[]): RedactionResult {
  if (spans.length === 0) return { text, redactions: 0, lines: [] };
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let last = 0;
  let line = 1;
  let redactions = 0;
  const lines: number[] = [];
  // Scans only its own range (an `indexOf` would run on to the end of a text without newlines).
  const countNewlines = (from: number, to: number): number => {
    let n = 0;
    for (let k = from; k < to; k++) if (text.charCodeAt(k) === 10) n++;
    return n;
  };
  for (let s = 0; s < spans.length;) {
    const start = spans[s].start;
    let end = spans[s].end;
    for (s++; s < spans.length && spans[s].start < end; s++) end = Math.max(end, spans[s].end);
    line += countNewlines(last, start);
    const inside = countNewlines(start, end);
    out += text.slice(last, start) + REDACTED + "\n".repeat(inside);
    // Lines that held removed characters: a span ending in a newline stops on the line before.
    const touched = text.charCodeAt(end - 1) === 10 ? inside - 1 : inside;
    for (let k = 0; k <= touched; k++) {
      if (lines[lines.length - 1] !== line + k) lines.push(line + k);
    }
    line += inside;
    redactions++;
    last = end;
  }
  return { text: out + text.slice(last), redactions, lines };
}

/**
 * Remove secret values from text derived from file content before it is stored or
 * returned (SEC2-03): source returned by `kai_read_range`, search snippets, context
 * excerpts, project rule files, symbol signatures, import specifiers and error messages.
 * What goes: private-key bodies, known token shapes (AWS, GitHub, GitLab, Slack,
 * Anthropic, OpenAI, Groq, Stripe, Google, npm, Hugging Face, SendGrid, JWTs), `Bearer`
 * and other `Authorization` values, connection-string keys and passwords, secret query
 * parameters, webhook URL secrets, the password in `scheme://user:password@host`, string
 * literals assigned to a name that says it holds a secret (`DB_PASSWORD = "..."`,
 * `apiKey: "..."`, `const TOKEN: &str = "..."`), and unquoted values of such names in
 * `.env`, YAML, INI, `.properties`, shell and XML text (see `RedactOptions.path`).
 *
 * Only the value is replaced, with `REDACTED`; names, types, parameters and ordinary
 * literals stay, and every newline stays, so line numbers of the result are those of the
 * input. Obvious placeholders and templates (`${TOKEN}`, `<your key>`, `...EXAMPLE`) are
 * kept. Linear in the length of the text. Never throws; idempotent.
 */
export function redactSecretsDetailed(text: string, opts: RedactOptions = {}): RedactionResult {
  if (!text) return { text, redactions: 0, lines: [] };
  try {
    const spans: Span[] = [];
    privateKeySpans(text, spans);
    tokenSpans(text, spans);
    prefixedSpans(text, spans);
    urlCredentialSpans(text, spans);
    assignedLiteralSpans(text, spans);
    unquotedSpans(text, textKindOf(opts.path), spans);
    return applySpans(text, spans);
  } catch {
    // Fail closed: if redaction itself fails, no line's content is kept (the lines are).
    const lines: number[] = [];
    let n = 0;
    const out = text.replace(/[^\n]*(\n|$)/g, (whole, nl: string) => {
      if (whole === "") return "";
      n++;
      lines.push(n);
      return REDACTED + nl;
    });
    return { text: out, redactions: lines.length, lines };
  }
}

/** `redactSecretsDetailed(text, opts).text`. */
export function redactSecrets(text: string, opts: RedactOptions = {}): string {
  return redactSecretsDetailed(text, opts).text;
}

/** An error's message, cut to `max` characters and with any secret values redacted. */
export function safeErrorMessage(err: unknown, max = 500): string {
  const msg = err instanceof Error ? err.message : String(err);
  const clipped = msg.length > max ? msg.slice(0, max - 1) + "…" : msg;
  return redactSecrets(clipped);
}
