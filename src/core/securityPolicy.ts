import fs from "fs";
import path from "path";
import { normalizeCanonicalForIdentity } from "./registry";
import { defaultIgnoreCase, matcherForPatterns, type IgnoreMatcher } from "./gitignore";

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
 *  - content:      whether file content holds a credential (`isSensitiveContent`).
 *  - redaction:    removing secret values from text that is stored or returned instead of
 *                  the file itself: symbol signatures and import specifiers (`redactSecrets`).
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
  /^\.env(\..+)?$/i,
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
];

/** True when a file NAME (not a path) marks credentials, keys or certificates. */
export function isSensitiveFileName(name: string): boolean {
  for (const pattern of SENSITIVE_FILE_PATTERNS) {
    if (pattern.test(name)) return true;
  }
  return false;
}

/** True when a directory name marks a credential store or repository internals. */
export function isSensitiveDirName(name: string): boolean {
  return SENSITIVE_DIR_NAMES.has(name.toLowerCase());
}

const foldsCase = (platform: string): boolean => platform === "win32" || platform === "darwin";

/**
 * True when the indexer never descends into a directory of this name: the default
 * exclusions (compared without case where the filesystem ignores case, so
 * `Node_Modules` on Windows is `node_modules`), and every hidden (dot) directory.
 */
export function isExcludedDirName(name: string, platform: string = process.platform): boolean {
  if (name.startsWith(".") && name !== "." && name !== "..") return true;
  if (DEFAULT_EXCLUDED_DIRS.has(name)) return true;
  return foldsCase(platform) && DEFAULT_EXCLUDED_DIRS.has(name.toLowerCase());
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
  // The directories above the entry were decided (and memoized) when the walk entered them.
  if (matcher?.ignoresPath(toPosixRel(e.relPath), e.kind)) return deny("ignored");
  if (e.isSymlink) {
    const targetRel = relativeWithinRoot(e.canonicalRoot, e.canonical, platform);
    if (targetRel === null) return deny("outside_root");
    return classifyRelPath(targetRel, e.kind, { ignore: matcher ?? undefined, platform });
  }
  return ALLOW;
}

export type RequestedPathCheck =
  { ok: true; rel: string; canonical: string | null } | { ok: false; reason: DenyReason };

/**
 * Validate a project-relative path that came from outside (an MCP tool argument, a
 * code-mode hint): no traversal, absolute or UNC forms, or null bytes; the path as
 * written and the place it resolves to must both pass `classifyRelPath` and stay inside
 * the project. `canonical` is null when nothing exists at the path yet (`allowMissing`).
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
  const resolved = classifyRelPath(targetRel, "file", { platform });
  if (!resolved.allowed) return { ok: false, reason: resolved.reason };
  return { ok: true, rel, canonical };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export type VerifiedRead =
  | { ok: true; buf: Buffer; stat: fs.Stats }
  | { ok: false; reason: "missing" | "not_file" | "too_large" | "changed"; stat?: fs.Stats };

/**
 * Read a file the caller has already cleared, so that a link swapped in after the
 * checks is not followed (SEC2-02, Step 6). The file is opened, the open descriptor is
 * compared with what the path names right now (`lstat`, which does not follow a link),
 * and only then read, up to `maxBytes`:
 *  - the path must still be a regular file, not a link;
 *  - it must be the same file (device and inode, compared exactly as 64-bit values: a
 *    Windows file id does not fit a double) as the one that was opened.
 * Pass a CANONICAL path (from `realpath`, or a parent's canonical path plus a name), so
 * no part of it is a link the caller did not judge. Throws only on unexpected I/O errors
 * (permission denied, a lock): callers treat that as unreadable.
 */
export function readVerifiedFile(canonicalPath: string, maxBytes: number): VerifiedRead {
  let fd: number;
  try {
    fd = fs.openSync(canonicalPath, "r");
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, reason: "missing" };
    if (code === "EISDIR") return { ok: false, reason: "not_file" };
    throw err;
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) return { ok: false, reason: "not_file", stat: opened };
    // Identity is compared on exact 64-bit values; sizes and times come from `opened`.
    const openedId = fs.fstatSync(fd, { bigint: true });
    let now: fs.BigIntStats;
    try {
      now = fs.lstatSync(canonicalPath, { bigint: true });
    } catch {
      return { ok: false, reason: "changed", stat: opened };
    }
    if (now.isSymbolicLink() || now.ino !== openedId.ino || now.dev !== openedId.dev) {
      return { ok: false, reason: "changed", stat: opened };
    }
    const size = opened.size;
    if (size > maxBytes) return { ok: false, reason: "too_large", stat: opened };
    // Read what is there, never more than the cap (the file may grow meanwhile).
    const buf = Buffer.alloc(Math.min(maxBytes + 1, Math.max(size, 0) + 1));
    let total = 0;
    for (;;) {
      if (total === buf.length) break;
      const n = fs.readSync(fd, buf, total, buf.length - total, null);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) return { ok: false, reason: "too_large", stat: opened };
    return { ok: true, buf: buf.subarray(0, total), stat: opened };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // nothing useful to do
    }
  }
}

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
// Redaction (signatures and other text derived from file content)
// ---------------------------------------------------------------------------

/** What a removed secret value is replaced with. Itself a placeholder, so redaction is idempotent. */
export const REDACTED = "<redacted>";

/**
 * Token shapes removed from derived text. Minimum lengths are lower than detection's
 * because a signature is cut at a length limit and a cut-off token must still go.
 */
const REDACT_TOKEN_PATTERNS: readonly RegExp[] = [
  /\b(?:AKIA|ASIA)(?=[0-9A-Z]*\d)[0-9A-Z]{8,}/g,
  /xox[abprs]-[A-Za-z0-9-]{6,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{8,}/g,
  /\bglpat-[A-Za-z0-9_-]{8,}/g,
  /sk-ant-[A-Za-z0-9_-]{8,}/g,
  /(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{20,}/g,
  /\bgsk_[A-Za-z0-9]{8,}/g,
  /(?<![A-Za-z0-9])[sr]k_(?:live|test)_[A-Za-z0-9]{8,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, // JWT
];

/** `Bearer <token>`, Azure keys, and `Password=` inside a connection string (after `;` or a quote). */
const REDACT_PREFIXED: readonly RegExp[] = [
  /(\bBearer\s+)([A-Za-z0-9._~+/-]{16,}=*)/g,
  /(\b(?:AccountKey|SharedAccessKey|SharedAccessSignature)\s*=\s*)([^;'"`\s]{4,})/gi,
  /((?<=[;"'`]\s*)(?:Password|Pwd)=)([^;'"`\s]+)/gi,
];

/** `scheme://user:password@host` (or `redis://:password@host`): the password part. */
const URL_CREDENTIALS = /([a-z][a-z0-9+.-]*:\/\/[^\s:/?#@'"`]*:)([^\s@/'"`]+)(@)/gi;

const PRIVATE_KEY_BLOCK = new RegExp(
  PK_OPEN.replace(/-/g, "\\-") +
    "([A-Z0-9 ]*)PRIVATE KEY( BLOCK)?-----[\\s\\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)",
  "g"
);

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

/** Text right before a literal that assigns it to a name: `NAME =`, `name: T =`, `"name":`, `name :=`, `name =>`. */
const ASSIGNED_TO =
  /([A-Za-z_$][\w$-]*)["']?\s*(?::\s*[^=;,"'`(){}\n]{0,60}?)?\s*(?:=>|:=|=|:)\s*&?\s*$/;

/**
 * Replace the value of every string literal assigned to a secret-named target. `"` and
 * `'` literals end at a newline; template literals may span lines. A literal cut off by
 * the end of the text (a truncated signature) is still judged and redacted.
 */
function redactAssignedLiterals(text: string): string {
  let out = "";
  let last = 0;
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
    const value = text.slice(i + 1, end);
    const assigned = ASSIGNED_TO.exec(text.slice(Math.max(0, i - 120), i));
    if (
      assigned &&
      value.length > 0 &&
      isSecretName(assigned[1]) &&
      !isPlaceholderSecret(value) &&
      !isTemplateValue(value)
    ) {
      out += text.slice(last, i) + q + REDACTED + (closed ? q : "");
      last = closed ? end + 1 : end;
    }
    i = closed ? end + 1 : Math.max(end, i + 1);
  }
  return last === 0 ? text : out + text.slice(last);
}

/** Cheap pre-check: text with none of these cannot hold anything `redactSecrets` removes. */
const MAY_HOLD_SECRET =
  /["'`=@]|BEGIN|Bearer|AKIA|ASIA|gh[pousr]_|github_pat_|glpat-|xox[abprs]-|sk[-_]|rk_|gsk_|AIza|npm_|eyJ/;

/**
 * Remove secret values from text derived from file content before it is stored in the
 * index or returned to a client (SEC2-03): symbol signatures and import specifiers.
 * What goes: private-key bodies, known token shapes (AWS, GitHub, GitLab, Slack,
 * Anthropic, OpenAI, Stripe, Google, npm, JWTs), `Bearer` tokens, connection-string keys,
 * the password in `scheme://user:password@host`, and string literals assigned to a name
 * that says it holds a secret (`DB_PASSWORD = "..."`, `apiKey: "..."`,
 * `const TOKEN: &str = "..."`). Names, types, parameters and ordinary literals stay, so
 * the result still says what the symbol is. Obvious placeholders and templates
 * (`${TOKEN}`, `<your key>`) are kept. Never throws; idempotent.
 */
export function redactSecrets(text: string): string {
  if (!text || !MAY_HOLD_SECRET.test(text)) return text;
  try {
    let out = text.replace(PRIVATE_KEY_BLOCK, (_m, kind: string, block: string | undefined) => {
      const tail = (kind ?? "") + "PRIVATE KEY" + (block ?? "") + "-----";
      return PK_OPEN + tail + REDACTED + "-----" + "END " + tail;
    });
    for (const re of REDACT_TOKEN_PATTERNS) {
      out = out.replace(re, (tok) => (isPlaceholderSecret(tok) ? tok : REDACTED));
    }
    for (const re of REDACT_PREFIXED) {
      out = out.replace(re, (whole, prefix: string, value: string) =>
        isPlaceholderSecret(value) || isTemplateValue(value) ? whole : prefix + REDACTED
      );
    }
    out = out.replace(URL_CREDENTIALS, (whole, head: string, pass: string, at: string) =>
      isPlaceholderSecret(pass) || isTemplateValue(pass) ? whole : head + REDACTED + at
    );
    return redactAssignedLiterals(out);
  } catch {
    // Fail closed: if redaction itself fails, nothing derived from the text is kept.
    return REDACTED;
  }
}

/** An error's message, cut to `max` characters and with any secret values redacted. */
export function safeErrorMessage(err: unknown, max = 500): string {
  const msg = err instanceof Error ? err.message : String(err);
  const clipped = msg.length > max ? msg.slice(0, max - 1) + "…" : msg;
  return redactSecrets(clipped);
}
