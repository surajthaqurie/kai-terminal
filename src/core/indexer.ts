import fs from "fs";
import path from "path";
import crypto from "crypto";
import type {
  IndexedDependency,
  IndexedFile,
  IndexedSymbol,
  ProjectIndex,
  ProjectMeta,
  IndexChangeSet,
  SkippedFileRecord,
  SkipReason,
  ScanSummary,
} from "./types";
import {
  checkPersistenceConsistency,
  loadProjectIndex,
  saveProjectIndex,
  ProjectLock,
  resolveCanonicalPath,
  getProjectMetaPath,
  atomicWriteJson,
  markProjectGraphStatus,
  isWithinProjectBoundary,
  normalizePathForIdentity,
  normalizeCanonicalForIdentity,
  newProjectIncarnation,
  SCHEMA_VERSION,
} from "./registry";
import { extractSymbolsAndDeps, EXTRACTOR_VERSION } from "./symbolExtractor";
import { resolveAllDependencies } from "./importResolver";
import { buildAliasLookup } from "./tsconfigAliases";
import { buildPythonLayout } from "./pythonRoots";
import { buildGoModules, buildRustCrates } from "./rustGoModules";
import { IGNORE_FILE_NAMES, ProjectIgnoreMatcher, readIgnoreFileWithinRoot } from "./gitignore";
import {
  DEFAULT_EXCLUDED_DIRS,
  classifyRelPath,
  evaluateWalkEntry,
  hasRealPrivateKey,
  hasRealSecretMatch,
  isPlaceholderSecret,
  isSensitiveContent,
  isSensitiveFileName,
  matchesIgnorePattern,
  readVerifiedFile,
  redactSecrets,
  relativeWithinRoot,
  safeErrorMessage,
  toPosixRel,
} from "./securityPolicy";

// The shared security policy (./securityPolicy) owns these; they stay importable from
// here for existing callers.
export {
  DEFAULT_EXCLUDED_DIRS,
  hasRealPrivateKey,
  hasRealSecretMatch,
  isPlaceholderSecret,
  isSensitiveContent,
  matchesIgnorePattern,
  toPosixRel,
};

// Re-exported so existing importers of the extractor keep working.
export { extractSymbolsAndDeps, EXTRACTOR_VERSION };

// Strict limits
const MAX_FILE_SIZE_BYTES = 512 * 1024; // 512 KB
/** Files indexed per project unless `KAI_MAX_INDEX_FILES` says otherwise. */
export const DEFAULT_MAX_TOTAL_FILES = 10000;
/** Bounds for `KAI_MAX_INDEX_FILES`: a value outside is clamped, not rejected. */
export const MIN_ENV_MAX_TOTAL_FILES = 100;
/**
 * Ceiling for any cap (env or option): the index is one JSON snapshot loaded whole, and
 * `index.json` may not exceed `MAX_INDEX_FILE_BYTES` (256 MB; registry.ts). Measured in
 * format 2: 2.3-5.8 KB per file on real repositories, 8.0 KB on the heaviest seen, 3.6 KB
 * on a synthetic TypeScript project. 30,000 files at 8 KB is 240 MB, under the ceiling.
 * (50,000 in the older format, 10-21 KB per file, went past V8's 512 MB string limit.)
 */
export const HARD_MAX_TOTAL_FILES = 30000;
const MAX_TRAVERSAL_DEPTH = 20;

/**
 * The file-count cap for a scan: `KAI_MAX_INDEX_FILES` when it is a whole number
 * (clamped to `MIN_ENV_MAX_TOTAL_FILES`..`HARD_MAX_TOTAL_FILES`), else the default.
 * Anything that is not a plain decimal integer is ignored rather than guessed at.
 */
export function resolveMaxTotalFiles(raw: string | undefined = process.env.KAI_MAX_INDEX_FILES) {
  const text = raw?.trim();
  if (!text || !/^\d{1,9}$/.test(text)) return DEFAULT_MAX_TOTAL_FILES;
  return Math.min(Math.max(Number(text), MIN_ENV_MAX_TOTAL_FILES), HARD_MAX_TOTAL_FILES);
}
/** How long a failed read is remembered before the file is read again. */
const UNREADABLE_RETRY_MS = 60_000;

/**
 * True when a skip record still describes the file on disk. Compares only
 * stat metadata (size, mtime, and ctime when both sides carry it), so any
 * edit, replacement or permission change invalidates the record and the
 * file is inspected again.
 */
export function skipRecordMatches(
  rec: SkippedFileRecord | undefined,
  stat: { size: number; mtimeMs: number; ctimeMs?: number },
  nowMs: number = Date.now()
): boolean {
  if (!rec) return false;
  // A failed read can be transient (a lock held by an editor or antivirus), so
  // unlike a content verdict it is retried once the record is old enough.
  if (rec.reason === "unreadable") {
    if (rec.recordedAtMs === undefined || nowMs - rec.recordedAtMs > UNREADABLE_RETRY_MS) {
      return false;
    }
  }
  if (rec.sizeBytes !== stat.size || rec.mtimeMs !== stat.mtimeMs) return false;
  if (rec.ctimeMs !== undefined && stat.ctimeMs !== undefined && rec.ctimeMs !== stat.ctimeMs) {
    return false;
  }
  return true;
}

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".bmp",
  ".ico",
  ".webp",
  ".svgz",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".obj",
  ".o",
  ".a",
  ".lib",
  ".woff",
  ".woff2",
  ".ttf",
  ".eot",
  ".mp3",
  ".mp4",
  ".wav",
  ".avi",
  ".mov",
  ".db",
  ".sqlite",
  ".sqlite3",
  ".wasm",
  ".pyc",
  ".pyo",
  ".pyd",
  ".class",
  ".dex",
  ".iso",
  ".dmg",
  ".pkg",
  ".deb",
  ".rpm",
  ".node",
  ".jar",
]);

/** True when a file NAME marks credentials, keys or certificates (the shared policy's list). */
export function isSensitiveFile(filename: string): boolean {
  return isSensitiveFileName(filename);
}

/**
 * True when a link's TARGET is a sensitive file by name. The scan used to test only the
 * link's own name, so `notes.txt -> .env` (or `-> id_rsa`) was indexed and readable (SEC-05).
 * `resolved` is the real path of the entry (the entry's own path when it is not a link).
 */
export function targetIsSensitive(resolved: string): boolean {
  return isSensitiveFile(path.basename(resolved));
}

export function isBinaryFile(filename: string, sampleBuffer?: Buffer): boolean {
  const ext = path.extname(filename).toLowerCase();
  if (BINARY_EXTENSIONS.has(ext)) return true;

  if (sampleBuffer && sampleBuffer.length > 0) {
    // Check first 8KB for null byte (512B misses many binaries)
    const checkLength = Math.min(sampleBuffer.length, 8192);
    let controlCharCount = 0;
    for (let i = 0; i < checkLength; i++) {
      const b = sampleBuffer[i];
      if (b === 0) return true; // Null byte indicates binary
      // Count control characters excluding standard whitespace (\t = 9, \n = 10, \r = 13)
      if (b < 0x08 || (b > 0x0d && b < 0x20)) {
        controlCharCount++;
      }
    }
    // High ratio of control chars indicates binary payload
    if (controlCharCount > checkLength * 0.2) return true;
  }
  return false;
}

function detectLanguage(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  switch (ext) {
    case ".ts":
    case ".tsx":
      return "typescript";
    case ".js":
    case ".jsx":
    case ".mjs":
    case ".cjs":
      return "javascript";
    case ".rs":
      return "rust";
    case ".py":
      return "python";
    case ".go":
      return "go";
    case ".json":
      return "json";
    case ".md":
    case ".markdown":
      return "markdown";
    case ".html":
      return "html";
    case ".css":
    case ".scss":
      return "css";
    case ".toml":
      return "toml";
    case ".yaml":
    case ".yml":
      return "yaml";
    case ".sh":
    case ".bash":
      return "shell";
    default:
      return "text";
  }
}

/**
 * The patterns of the project ROOT's ignore files (.gitignore, .ignore), if present.
 *
 * The walks no longer use this: they read every directory's ignore files through a
 * `ProjectIgnoreMatcher` (./gitignore). Kept for callers that want the root list.
 */
export function loadIgnorePatterns(projectRoot: string): string[] {
  const ignorePatterns: string[] = [];
  const canonicalRoot = resolveCanonicalPath(projectRoot);
  const candidates = [".gitignore", ".ignore"];

  for (const candidate of candidates) {
    const fullPath = path.join(canonicalRoot, candidate);
    try {
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      if (!isWithinProjectBoundary(realTarget, canonicalRoot)) {
        continue; // Symlink points outside project boundary
      }
      // Opened, checked and read through the verified reader, up to the size cap (S5).
      const read = readVerifiedFile(realTarget, MAX_FILE_SIZE_BYTES, { root: canonicalRoot });
      if (!read.ok) continue;
      const content = read.buf.toString("utf-8");
      const lines = content
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
      ignorePatterns.push(...lines);
    } catch {
      // Ignore read failure
    }
  }
  return ignorePatterns;
}

/**
 * Load project guidance files (.cursorrules, AGENTS.md, CLAUDE.md, etc.)
 */
export function loadProjectRules(projectRoot: string): string[] {
  const ruleFiles = [".cursorrules", "AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", "AI_RULES.md"];
  const rules: string[] = [];
  const canonicalRoot = resolveCanonicalPath(projectRoot);

  for (const file of ruleFiles) {
    const fullPath = path.join(canonicalRoot, file);
    try {
      let realTarget: string;
      try {
        realTarget = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      // A rule file that is a link is judged by where it leads (SEC2-04): inside the
      // project, and not a credential file or anything inside `.git`, `.ssh`, ... A link
      // into an ordinary hidden or excluded folder (`.github/AGENTS.md`) is still a rule
      // file, so only the sensitive tier applies here.
      const targetRel = relativeWithinRoot(canonicalRoot, realTarget);
      if (targetRel === null) continue; // Symlink points outside project boundary
      const verdict = classifyRelPath(targetRel, "file");
      if (!verdict.allowed && verdict.reason === "sensitive") continue;
      const read = readVerifiedFile(realTarget, MAX_FILE_SIZE_BYTES, { root: canonicalRoot });
      if (!read.ok) continue; // Missing, oversized, not a file, or swapped meanwhile
      const content = read.buf.toString("utf-8");
      if (isSensitiveContent(content)) {
        continue; // Exclude rule files containing credentials or secrets
      }
      // Stored in the index and returned by kai_get_context: secret values go (S1).
      rules.push(`[Rule File: ${file}]\n${redactSecrets(content.trim(), { path: file })}`);
    } catch {
      // Ignore missing or unreadable rule file
    }
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Freshness check (detectStaleIndexEntries): runs before every graph read
// ---------------------------------------------------------------------------

/**
 * Files whose mtime/ctime fall within this window before the index snapshot
 * was stamped are "racily clean" (the git term): a same-size edit landing in
 * the same coarse filesystem timestamp tick would be invisible to a
 * mtime/size/ctime comparison, so their content hash is re-verified instead.
 * 2 s covers FAT-style granularity; the rest is slack for hashing lag during
 * the build. The set is bounded by RACY_REHASH_MAX_FILES per check.
 */
const RACY_TIMESTAMP_WINDOW_MS = 5000;
const RACY_REHASH_MAX_FILES = 200;
/**
 * A directory listing is reused while the directory's mtime and ctime are unchanged
 * (creating, deleting or renaming an entry updates them on NTFS, ext4, APFS, ...), but
 * never for longer than this: past it every directory is listed again, for filesystems
 * that do not keep a directory's timestamps up to date (FAT/exFAT volumes, some network
 * shares). The tracked files themselves are stat'ed on every check, whatever this says.
 */
export const FRESHNESS_RELIST_INTERVAL_MS = 30_000;
/** Tracked files stat'ed concurrently by the asynchronous check. */
const STAT_CONCURRENCY = 64;

export interface StaleIndexReport {
  isStale: boolean;
  staleFiles: string[];
  deletedFiles: string[];
  newFiles: string[];
  /**
   * The snapshot's own scan stopped at the file-count cap, so files beyond it
   * are unindexed by design and cannot be told apart from new files. New-file
   * detection is skipped (it would otherwise report "new" forever and force a
   * rebuild on every read); callers must surface the incomplete scan.
   */
  scanIncomplete: boolean;
  /**
   * The snapshot's symbols came from an older extractor revision. This counts
   * as stale so one refresh re-extracts every file; the rebuilt snapshot
   * carries the current revision and the check then settles.
   */
  extractorOutdated: boolean;
}

/** One entry of a remembered directory listing. */
interface ListedEntry {
  name: string;
  isLink: boolean;
  isDir: boolean;
  isFile: boolean;
  /** The shared policy's verdict on an ordinary (non-link) entry, decided when it was listed. */
  allowed?: boolean;
}

/** What the freshness walk remembers about a directory between checks (P1). */
interface DirListing {
  mtimeMs: number;
  ctimeMs: number;
  /**
   * Listed long enough after its last change that an unchanged mtime/ctime proves an
   * unchanged listing (a listing taken in the same timestamp tick as a change is not).
   */
  settled: boolean;
  /** The root-relative path the walk reached the directory by (verdicts depend on it). */
  reachedAs: string;
  entries: ListedEntry[];
  /** Entry names exactly as on disk (the case-only-rename check needs the spelling). */
  names: Set<string>;
  /** The ignore files (`.gitignore`, `.ignore`) the directory holds, as a sorted key. */
  ignoreFiles: string;
}

interface FreshnessMemo {
  /** By identity key of the canonical directory. */
  listings: Map<string, DirListing>;
  /** Ignore files the walk read: path -> stat signature. Any change discards every listing. */
  ignoreFiles: Map<string, string>;
  /** When every directory was last listed afresh. */
  listedAllAt: number;
  /** Racily clean files whose bytes were verified after their timestamps settled: rel -> `sig|sha`. */
  verified: Map<string, string>;
}

const freshnessMemos = new Map<string, FreshnessMemo>();
const MAX_MEMO_ROOTS = 16;
const MAX_VERIFIED_FILES = 200_000;

function freshnessMemoFor(canonicalRoot: string): FreshnessMemo {
  const key = normalizeCanonicalForIdentity(canonicalRoot);
  let memo = freshnessMemos.get(key);
  if (!memo) {
    if (freshnessMemos.size >= MAX_MEMO_ROOTS) {
      const oldest = freshnessMemos.keys().next().value;
      if (oldest !== undefined) freshnessMemos.delete(oldest);
    }
    memo = { listings: new Map(), ignoreFiles: new Map(), listedAllAt: 0, verified: new Map() };
    freshnessMemos.set(key, memo);
  }
  return memo;
}

/**
 * Forget what the freshness check remembers about a project, so its next check lists
 * every directory again (`changedRel` given: only the directories that path touches).
 * Called on every write signal Kai sees: `kai_sync_graph`, `kai_refresh_index` and the
 * `--watch` watcher's change events. Correctness never depends on it (directory
 * timestamps already reveal created, deleted and renamed entries); it only makes a
 * known change cost nothing to notice.
 */
export function invalidateFreshnessMemo(canonicalRoot?: string, changedRel?: string): void {
  if (canonicalRoot === undefined) {
    freshnessMemos.clear();
    return;
  }
  const key = normalizeCanonicalForIdentity(canonicalRoot);
  const memo = freshnessMemos.get(key);
  if (!memo) return;
  const rel = changedRel ? toPosixRel(changedRel).replace(/^\/+|\/+$/g, "") : "";
  const base = rel.split("/").pop() ?? "";
  if (!rel || (IGNORE_FILE_NAMES as readonly string[]).includes(base.toLowerCase())) {
    freshnessMemos.delete(key);
    return;
  }
  // The changed entry (if it is a directory) and the directory that holds it.
  for (const r of [rel, rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : ""]) {
    memo.listings.delete(
      normalizeCanonicalForIdentity(r ? path.join(canonicalRoot, r) : canonicalRoot)
    );
  }
}

function statSignature(st: { size: number; mtimeMs: number; ctimeMs?: number }): string {
  return `${st.size}:${st.mtimeMs}:${st.ctimeMs ?? ""}`;
}

/**
 * The sha256 the indexer would compute for the file now, or null when it cannot be read
 * as indexed (missing, changed while read, a link where none was, grown past the cap).
 * Read through the verified reader with the indexer's own size cap, anchored at the root:
 * every folder between the root and the file is checked not to be a link, so no
 * realpath per file is needed.
 */
function liveContentHash(
  canonicalRoot: string,
  file: IndexedFile,
  fullPath: string
): string | null {
  const target =
    file.canonicalPath && relativeWithinRoot(canonicalRoot, file.canonicalPath) !== null
      ? file.canonicalPath
      : fullPath;
  try {
    const read = readVerifiedFile(target, MAX_FILE_SIZE_BYTES, { root: canonicalRoot });
    if (!read.ok) return null;
    return crypto.createHash("sha256").update(read.buf.toString("utf-8")).digest("hex");
  } catch {
    return null; // Unreadable now (a lock): reported stale, retried on the next check.
  }
}

interface TrackedContext {
  canonicalRoot: string;
  snapshotMs: number;
  memo: FreshnessMemo;
  racyRehashes: number;
  onDiskNameMatches: (full: string) => boolean;
}

/** One tracked file against its stat (null: it could not be stat'ed). */
function judgeTrackedFile(
  rel: string,
  file: IndexedFile,
  fullPath: string,
  stat: fs.Stats | null,
  c: TrackedContext
): "ok" | "stale" | "deleted" {
  if (!stat) return "deleted";
  if (stat.mtimeMs !== file.mtimeMs || stat.size !== file.sizeBytes) return "stale";
  // ctime cannot be set by user-space tools, so it exposes edits that
  // restored mtime (e.g. `touch -r`, utimes) at the same size.
  if (file.ctimeMs !== undefined && stat.ctimeMs !== undefined && stat.ctimeMs !== file.ctimeMs) {
    return "stale";
  }
  // Racily clean: timestamps too close to the snapshot to prove the content is
  // unchanged, so compare the actual bytes. A file verified once its timestamps had
  // settled (RACY_TIMESTAMP_WINDOW_MS after them) needs no second look while its stat
  // is the same: any later write moves mtime past the old tick, and restoring mtime
  // moves ctime. Before, the same files were re-hashed on every check forever.
  if (
    Number.isFinite(c.snapshotMs) &&
    c.snapshotMs - Math.max(file.mtimeMs, file.ctimeMs ?? 0) < RACY_TIMESTAMP_WINDOW_MS
  ) {
    const sig = `${statSignature(stat)}|${file.sha256}`;
    if (c.memo.verified.get(rel) !== sig && c.racyRehashes < RACY_REHASH_MAX_FILES) {
      c.racyRehashes++;
      const live = liveContentHash(c.canonicalRoot, file, fullPath);
      if (live !== file.sha256) return "stale";
      if (Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) >= RACY_TIMESTAMP_WINDOW_MS) {
        if (c.memo.verified.size >= MAX_VERIFIED_FILES) c.memo.verified.clear();
        c.memo.verified.set(rel, sig);
      }
    }
  }
  // Case-only rename on case-insensitive filesystems: the old key still
  // stats but the on-disk spelling differs. (Comparing against the real
  // directory listing also means a symlinked file is not mistaken for a
  // rename, which a basename-of-realpath comparison did.)
  if (!c.onDiskNameMatches(fullPath)) return "stale";
  return "ok";
}

/** Everything a check needs before the tracked files are judged. */
function prepareFreshnessCheck(index: ProjectIndex) {
  const canonicalRoot = resolveCanonicalPath(index.meta.canonicalPath);
  const memo = freshnessMemoFor(canonicalRoot);
  const scanIncomplete = index.scan?.fileLimitReached === true;
  // New files first: the walk lists (or re-validates) every directory, and the
  // case-only-rename check below reads the names it already has.
  const namesByDir = new Map<string, Set<string> | null>();
  let newFiles: string[] = [];
  if (!scanIncomplete) {
    try {
      newFiles = detectUntrackedNewFiles(canonicalRoot, index, memo, namesByDir);
    } catch {
      newFiles = [];
    }
  }
  // Directory listings, read once per directory, for the case-only-rename check (a
  // realpath per file costs ~7x a stat on Windows and dominated the whole check).
  const onDiskNameMatches = (full: string): boolean => {
    const dir = path.dirname(full);
    let names = namesByDir.get(dir);
    if (names === undefined) {
      try {
        names = new Set(fs.readdirSync(dir));
      } catch {
        names = null;
      }
      namesByDir.set(dir, names);
    }
    // An unreadable directory cannot disprove the name (the stat already succeeded).
    return names === null || names.has(path.basename(full));
  };
  const ctx: TrackedContext = {
    canonicalRoot,
    snapshotMs: Date.parse(index.generatedAt),
    memo,
    racyRehashes: 0,
    onDiskNameMatches,
  };
  const tracked = Object.entries(index.files).map(
    ([rel, file]) => [rel, file, path.join(canonicalRoot, rel)] as const
  );
  return { ctx, tracked, newFiles, scanIncomplete };
}

function finishFreshnessCheck(
  index: ProjectIndex,
  staleFiles: string[],
  deletedFiles: string[],
  newFiles: string[],
  scanIncomplete: boolean
): StaleIndexReport {
  const extractorOutdated = index.extractorVersion !== EXTRACTOR_VERSION;
  // A capped snapshot is rebuilt once when the user has since raised the cap
  // through KAI_MAX_INDEX_FILES (an explicit setting only: the default cannot
  // tell a snapshot capped by a caller's option from one capped by the default).
  // The rebuilt snapshot records the new limit, so this settles.
  const capRaised =
    scanIncomplete &&
    process.env.KAI_MAX_INDEX_FILES !== undefined &&
    resolveMaxTotalFiles() > (index.scan?.fileLimit ?? 0);
  const isStale =
    staleFiles.length > 0 ||
    deletedFiles.length > 0 ||
    newFiles.length > 0 ||
    extractorOutdated ||
    capRaised;
  return { isStale, staleFiles, deletedFiles, newFiles, scanIncomplete, extractorOutdated };
}

/**
 * Detection of stale index entries after external filesystem changes.
 *
 * Covers modified/deleted tracked files (mtime/size/ctime of EVERY tracked file on every
 * call, plus a content re-hash for racily-clean files so a same-size edit with a
 * preserved or coarse timestamp is still caught), case-only renames (on-disk spelling on
 * case-insensitive filesystems), and untracked new files (a readdir-only walk with the
 * same exclusion rules as the indexer, so excluded files never mark stale).
 *
 * What is remembered between calls in this process, and why nothing is hidden by it:
 * a directory's listing (and the policy's verdict on its ordinary entries) is reused
 * only while the directory's mtime and ctime are unchanged, it was listed after they
 * settled, no ignore file changed, and it is younger than FRESHNESS_RELIST_INTERVAL_MS;
 * a racily clean file's verified hash is reused only while its stat is unchanged.
 * Tracked files are stat'ed on every call, so an edit is seen by the very next check.
 */
export function detectStaleIndexEntries(index: ProjectIndex): StaleIndexReport {
  const { ctx, tracked, newFiles, scanIncomplete } = prepareFreshnessCheck(index);
  const staleFiles: string[] = [];
  const deletedFiles: string[] = [];
  for (const [rel, file, fullPath] of tracked) {
    let stat: fs.Stats | null;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      stat = null;
    }
    let verdict: "ok" | "stale" | "deleted";
    try {
      verdict = judgeTrackedFile(rel, file, fullPath, stat, ctx);
    } catch {
      verdict = "deleted";
    }
    if (verdict === "stale") staleFiles.push(rel);
    else if (verdict === "deleted") deletedFiles.push(rel);
  }
  return finishFreshnessCheck(index, staleFiles, deletedFiles, newFiles, scanIncomplete);
}

/** `fs.stat` of every path, at most `concurrency` at a time; null where it failed. */
function statMany(paths: readonly string[], concurrency: number): Promise<Array<fs.Stats | null>> {
  const out: Array<fs.Stats | null> = new Array<fs.Stats | null>(paths.length).fill(null);
  if (paths.length === 0) return Promise.resolve(out);
  return new Promise((resolve) => {
    let next = 0;
    let done = 0;
    const launch = (): void => {
      const i = next++;
      fs.stat(paths[i], (err, st) => {
        out[i] = err ? null : st;
        done++;
        if (next < paths.length) launch();
        else if (done === paths.length) resolve(out);
      });
    };
    for (let k = 0; k < Math.min(concurrency, paths.length); k++) launch();
  });
}

/**
 * The same check as `detectStaleIndexEntries`, with the tracked files stat'ed
 * concurrently instead of one after another (the freshness gate of every graph read
 * uses this: on Windows a synchronous stat per file was most of the gate's cost).
 * Same answers; the event loop stays free while the stats run.
 */
export async function detectStaleIndexEntriesAsync(index: ProjectIndex): Promise<StaleIndexReport> {
  const { ctx, tracked, newFiles, scanIncomplete } = prepareFreshnessCheck(index);
  const stats = await statMany(
    tracked.map((t) => t[2]),
    STAT_CONCURRENCY
  );
  const staleFiles: string[] = [];
  const deletedFiles: string[] = [];
  for (let i = 0; i < tracked.length; i++) {
    const [rel, file, fullPath] = tracked[i];
    let verdict: "ok" | "stale" | "deleted";
    try {
      verdict = judgeTrackedFile(rel, file, fullPath, stats[i], ctx);
    } catch {
      verdict = "deleted";
    }
    if (verdict === "stale") staleFiles.push(rel);
    else if (verdict === "deleted") deletedFiles.push(rel);
  }
  return finishFreshnessCheck(index, staleFiles, deletedFiles, newFiles, scanIncomplete);
}

const foldsNameCase = process.platform === "win32" || process.platform === "darwin";

function ignoreFilesKey(names: Iterable<string>): string {
  const found: string[] = [];
  for (const n of names) {
    const k = foldsNameCase ? n.toLowerCase() : n;
    if ((IGNORE_FILE_NAMES as readonly string[]).includes(k)) found.push(k);
  }
  return found.sort().join("\n");
}

/**
 * Readdir-only scan for files present on disk that the index does not track. Mirrors
 * the indexer's exclusion rules (excluded dirs, dot dirs, .gitignore patterns, sensitive
 * names, binary extensions, size cap) without reading file contents, so excluded files
 * never report stale. Collects at most 50 entries; finding even one proves staleness.
 *
 * Each directory is stat'ed; its listing is read again only when its mtime/ctime moved
 * (see `detectStaleIndexEntries` for what is remembered). `namesByDir` receives the
 * listing of every directory visited, by its reached path.
 */
function detectUntrackedNewFiles(
  canonicalRoot: string,
  index: ProjectIndex,
  memo: FreshnessMemo,
  namesByDir: Map<string, Set<string> | null>,
  limit: number = 50
): string[] {
  const found: string[] = [];
  const now = Date.now();
  // An ignore file edited in place changes no directory timestamp: every verdict may
  // then be wrong, so all listings go.
  for (const [file, sig] of memo.ignoreFiles) {
    let current: string;
    try {
      current = statSignature(fs.statSync(file));
    } catch {
      current = "";
    }
    if (current !== sig) {
      memo.listings.clear();
      memo.ignoreFiles.clear();
      break;
    }
  }
  const relistAll = now - memo.listedAllAt > FRESHNESS_RELIST_INTERVAL_MS;
  if (relistAll) {
    memo.listings.clear();
    memo.ignoreFiles.clear();
  }

  const listingsByRel = new Map<string, DirListing>();
  // The same ignore rules as the indexer's walk, nested `.gitignore` files included.
  // The listing already says whether a directory has an ignore file, so absent ones
  // cost nothing (a realpath per directory and name did before).
  const ignore = new ProjectIgnoreMatcher(canonicalRoot, {
    readIgnoreFile: (dirRel, name) => {
      const listing = listingsByRel.get(dirRel);
      if (
        listing &&
        !listing.ignoreFiles.split("\n").includes(foldsNameCase ? name.toLowerCase() : name)
      ) {
        return null;
      }
      const text = readIgnoreFileWithinRoot(canonicalRoot, dirRel, name);
      // Remembered even when refused (a link leading out, over the size cap): an edit
      // in place that makes it readable must discard the listings too.
      const full = path.join(canonicalRoot, dirRel, name);
      try {
        memo.ignoreFiles.set(full, statSignature(fs.statSync(full)));
      } catch {
        memo.ignoreFiles.set(full, "");
      }
      return text;
    },
  });
  // Visit directories in the same order, and dedupe them under the same
  // identity key, as the indexer's own walk. A directory reachable by two
  // paths (a link into the project) is then claimed by the same path in both
  // walks, so a file the indexer reached through the link is not reported as
  // new because this walk met the real directory first.
  const visited = new Set<string>();
  visited.add(normalizeCanonicalForIdentity(canonicalRoot));

  const walk = (
    dir: string,
    canonicalDir: string,
    rel: string,
    depth: number,
    verdictsValid: boolean
  ): void => {
    if (depth > MAX_TRAVERSAL_DEPTH) return;
    const key = normalizeCanonicalForIdentity(canonicalDir);
    let dirStat: fs.Stats;
    try {
      dirStat = fs.statSync(canonicalDir);
    } catch {
      memo.listings.delete(key);
      return;
    }
    let listing = memo.listings.get(key);
    let reuse =
      listing !== undefined &&
      listing.settled &&
      listing.mtimeMs === dirStat.mtimeMs &&
      listing.ctimeMs === dirStat.ctimeMs;
    if (!reuse || !listing) {
      let dirents: fs.Dirent[];
      try {
        // Listed through the canonical path, so a link swapped in after it was judged is
        // not followed (for an ordinary directory the two paths are the same).
        dirents = fs.readdirSync(canonicalDir, { withFileTypes: true });
      } catch {
        memo.listings.delete(key);
        return;
      }
      const names = new Set(dirents.map((d) => d.name));
      const fresh: DirListing = {
        mtimeMs: dirStat.mtimeMs,
        ctimeMs: dirStat.ctimeMs,
        settled: now - Math.max(dirStat.mtimeMs, dirStat.ctimeMs) >= RACY_TIMESTAMP_WINDOW_MS,
        reachedAs: rel,
        entries: dirents.map((d) => ({
          name: d.name,
          isLink: d.isSymbolicLink(),
          isDir: d.isDirectory(),
          isFile: d.isFile(),
        })),
        names,
        ignoreFiles: ignoreFilesKey(names),
      };
      // An ignore file that appeared or went away changes the verdicts below this directory.
      if (listing && listing.ignoreFiles !== fresh.ignoreFiles) verdictsValid = false;
      listing = fresh;
      memo.listings.set(key, listing);
      reuse = false;
    } else if (listing.reachedAs !== rel) {
      listing.reachedAs = rel;
      reuse = false;
    }
    listingsByRel.set(rel, listing);
    namesByDir.set(rel ? path.join(canonicalRoot, rel) : canonicalRoot, listing.names);
    const reuseVerdicts = reuse && verdictsValid;

    for (const entry of listing.entries) {
      if (found.length >= limit) return;
      const fullPath = path.join(dir, entry.name);
      const entryRel = rel ? `${rel}/${entry.name}` : entry.name;
      // Only a symlink (a junction counts as one) can lead somewhere else, so only
      // its target is resolved, exactly as the indexer does, and on every check. A
      // real entry of a directory already verified is where its parent is, and its
      // canonical path is the parent's plus its own name: no realpath (the dominant
      // cost of this walk). Both walks then ask the shared policy whether the entry
      // (and, for a link, the place it resolves to) may be indexed, so they can
      // never disagree.
      let canonical: string;
      let isDir = entry.isDir;
      let isFile = entry.isFile;
      let allowed: boolean | undefined;
      if (entry.isLink) {
        try {
          canonical = fs.realpathSync(fullPath);
          const st = fs.statSync(canonical);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue; // Dangling, looping or unreadable link
        }
      } else {
        canonical = path.join(canonicalDir, entry.name);
        if (reuseVerdicts) allowed = entry.allowed;
      }
      if (!isDir && !isFile) continue;
      if (allowed === undefined) {
        allowed = evaluateWalkEntry({
          canonicalRoot,
          relPath: entryRel,
          name: entry.name,
          isSymlink: entry.isLink,
          canonical,
          kind: isDir ? "dir" : "file",
          ignore,
        }).allowed;
        if (!entry.isLink) entry.allowed = allowed;
      }
      if (!allowed) continue;
      if (isDir) {
        const dirKey = normalizeCanonicalForIdentity(canonical);
        if (visited.has(dirKey)) continue;
        visited.add(dirKey);
        walk(fullPath, canonical, entryRel, depth + 1, verdictsValid);
      } else if (isFile) {
        // Tracked files are stat-checked by the caller; only unknown files need a look.
        if (Object.prototype.hasOwnProperty.call(index.files, entryRel)) continue;
        if (isBinaryFile(entry.name) || isBinaryFile(path.basename(canonical))) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(canonical);
        } catch {
          continue;
        }
        if (st.size > MAX_FILE_SIZE_BYTES) continue;
        // A file the indexer already inspected and rejected on content
        // (secret, binary, unreadable) is not "new" while its stat metadata
        // is unchanged; any change makes it new again so it is reconsidered.
        const rec =
          index.skipped && Object.prototype.hasOwnProperty.call(index.skipped, entryRel)
            ? index.skipped[entryRel]
            : undefined;
        if (skipRecordMatches(rec, st)) continue;
        found.push(entryRel);
      }
    }
  };
  walk(canonicalRoot, canonicalRoot, "", 0, true);
  if (relistAll && found.length < limit) memo.listedAllAt = now;
  return found;
}

// ---------------------------------------------------------------------------
// Incremental import resolution (P4)
// ---------------------------------------------------------------------------

/**
 * Files whose addition, removal or edit can change how imports resolve anywhere: the
 * configs the resolver reads (tsconfig/jsconfig aliases, package manifests, Go and Rust
 * module files, Python package layout). Any of them changing means a full resolution.
 */
const RESOLUTION_CONFIG_FILE =
  /^(?:[tj]sconfig(?:\..*)?\.json|package\.json|go\.(?:mod|work)|cargo\.toml|pyproject\.toml|setup\.(?:cfg|py)|__init__\.py)$/i;

/** The resolver inputs of the last build of each project in this process, by snapshot. */
const resolutionLayouts = new Map<string, { generatedAt: string; layout: string }>();

function rememberResolutionLayout(projectId: string, generatedAt: string, layout: string): void {
  if (resolutionLayouts.size >= 64 && !resolutionLayouts.has(projectId)) resolutionLayouts.clear();
  resolutionLayouts.set(projectId, { generatedAt, layout });
}

/** The project-wide resolver inputs, as one comparable string. */
function resolutionLayoutSignature(
  canonicalRoot: string,
  python: unknown,
  rust: unknown,
  go: unknown
): string {
  // The root configs are read even when they are not indexed files.
  const rootConfigs = ["tsconfig.json", "jsconfig.json"].map((name) => {
    try {
      return statSignature(fs.statSync(path.join(canonicalRoot, name)));
    } catch {
      return "";
    }
  });
  return JSON.stringify({ python, rust, go, rootConfigs }, (_key, value: unknown) =>
    value instanceof Map ? Array.from(value.entries()) : value
  );
}

/** Lower-case words of a specifier and its imported names: `../lib/foo.js` -> lib, foo, js. */
function specifierWords(dep: IndexedDependency): string[] {
  const words = dep.targetSpecifier
    .split(/[^A-Za-z0-9_$@-]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  for (const name of dep.importedSymbols ?? []) words.push(name.toLowerCase());
  return words;
}

/**
 * Which files' imports an incremental build must resolve again, or null for all of them.
 *
 * Every resolver (relative paths, aliases, Python, Rust, Go) maps a specifier to files
 * whose path ends in one of the specifier's words, or its imported names (Python's
 * `from pkg import mod`): a file's stem, or its folder's name for `index.ts`,
 * `__init__.py`, `mod.rs` and Go packages. So an added or removed file can only change
 * the answer for an import naming its stem or its folder, or one already resolved to a
 * removed file. Re-read files are always resolved. Anything that would change the
 * resolvers themselves (a config file, a different Python/Rust/Go layout, no record of
 * the previous build in this process) resolves everything.
 */
function importResolutionScope(a: {
  projectId: string;
  existingIndex: ProjectIndex | null;
  extractorCurrent: boolean;
  layoutSignature: string;
  indexedFiles: Record<string, IndexedFile>;
  extracted: ReadonlySet<string>;
  added: readonly string[];
  removed: readonly string[];
}): { files: Set<string> | null; reason: string } {
  if (!a.existingIndex || !a.extractorCurrent) return { files: null, reason: "full build" };
  const memo = resolutionLayouts.get(a.projectId);
  if (!memo || memo.generatedAt !== a.existingIndex.generatedAt) {
    return { files: null, reason: "previous build not made by this process" };
  }
  if (memo.layout !== a.layoutSignature) return { files: null, reason: "module layout changed" };
  for (const rel of [...a.added, ...a.removed, ...a.extracted]) {
    if (RESOLUTION_CONFIG_FILE.test(path.posix.basename(rel))) {
      return { files: null, reason: `resolver config changed (${rel})` };
    }
  }
  const files = new Set(a.extracted);
  const keys = new Set<string>();
  for (const rel of [...a.added, ...a.removed]) {
    const base = path.posix.basename(rel);
    const dot = base.indexOf(".");
    keys.add((dot > 0 ? base.slice(0, dot) : base).toLowerCase());
    const dir = path.posix.dirname(rel);
    if (dir !== ".") keys.add(path.posix.basename(dir).toLowerCase());
  }
  const removed = new Set(a.removed);
  if (keys.size === 0) return { files, reason: "no files added or removed" };
  for (const [rel, file] of Object.entries(a.indexedFiles)) {
    if (files.has(rel)) continue;
    for (const dep of file.dependencies) {
      const words = specifierWords(dep);
      if (
        (dep.resolvedPath && removed.has(dep.resolvedPath)) ||
        dep.resolvedPaths?.some((p) => removed.has(p)) ||
        // `.`, `..`: a folder's index, named by no word
        words.length === 0 ||
        words.some((w) => keys.has(w))
      ) {
        files.add(rel);
        break;
      }
    }
  }
  return { files, reason: `${a.added.length} added, ${a.removed.length} removed` };
}

let lastResolution: { mode: "full" | "incremental"; filesResolved: number; reason: string } = {
  mode: "full",
  filesResolved: 0,
  reason: "no build yet",
};

/** How the last build in this process resolved imports (diagnostics and tests). */
export function lastImportResolutionStats(): {
  mode: "full" | "incremental";
  filesResolved: number;
  reason: string;
} {
  return { ...lastResolution };
}

/**
 * The published snapshot, if a complete, consistent build of it started scanning
 * at or after `sinceMs`. Caller holds the project lock, so nothing is mid-publish.
 */
function publishedSnapshotScannedSince(projectId: string, sinceMs: number): ProjectIndex | null {
  try {
    const existing = loadProjectIndex(projectId);
    if (!existing || typeof existing.scanStartedAt !== "string") return null;
    const startedMs = Date.parse(existing.scanStartedAt);
    if (!Number.isFinite(startedMs) || startedMs < sinceMs) return null;
    if (existing.meta?.status !== "ready") return null;
    if (existing.extractorVersion !== EXTRACTOR_VERSION) return null;
    if (!checkPersistenceConsistency(projectId).consistent) return null;
    return existing;
  } catch {
    return null; // Unreadable or torn: rebuild as before.
  }
}

/**
 * Safe incremental project indexer
 */
export async function indexProject(
  meta: ProjectMeta,
  options: {
    forceRebuild?: boolean;
    excludePatterns?: string[];
    dryRun?: boolean;
    /** File-count cap for this scan (tests and constrained callers); overrides `KAI_MAX_INDEX_FILES`, never above HARD_MAX_TOTAL_FILES. */
    maxTotalFiles?: number;
    /**
     * Epoch ms at which the caller saw the graph go stale. If the published
     * snapshot's scan started at or after this moment (another session or
     * request rebuilt it meanwhile), it already covers what the caller saw:
     * return it instead of scanning the tree again.
     */
    reuseIfScannedSince?: number;
  } = {}
): Promise<ProjectIndex> {
  const lock = new ProjectLock(meta.id);
  if (!lock.acquire(6000)) {
    throw new Error(`Could not acquire index lock for project ${meta.name} (id: ${meta.id})`);
  }

  try {
    if (options.reuseIfScannedSince !== undefined && !options.forceRebuild && !options.dryRun) {
      const reusable = publishedSnapshotScannedSince(meta.id, options.reuseIfScannedSince);
      if (reusable) return reusable;
    }
    const scanStartedAt = new Date().toISOString();
    // Update status to indexing (inside try so a write failure here still
    // releases the lock via finally instead of wedging later acquisitions).
    const indexingMeta: ProjectMeta = {
      ...meta,
      status: "indexing",
      lastError: null,
    };
    if (!options.dryRun) {
      atomicWriteJson(getProjectMetaPath(meta.id), indexingMeta);
    }
    const canonicalRoot = resolveCanonicalPath(meta.canonicalPath);
    const existingIndex = options.forceRebuild ? null : loadProjectIndex(meta.id);
    // Symbols written by an older extractor are re-extracted (the file is
    // re-read) even when its stat metadata is unchanged. That is a
    // reprocessing pass, not a content change, so it is not reported as
    // `modified`.
    const extractorCurrent = existingIndex?.extractorVersion === EXTRACTOR_VERSION;
    // Normalize legacy keys: indexes written on Windows used backslash
    // separators (`src\a.ts`). Lookups below use POSIX keys (`src/a.ts`).
    const existingFiles = Object.create(null) as Record<string, IndexedFile>;
    const deletedCandidates = new Map<string, IndexedFile>();
    if (existingIndex) {
      for (const [k, v] of Object.entries(existingIndex.files)) {
        const normKey = toPosixRel(k);
        existingFiles[normKey] = v;
        deletedCandidates.set(normKey, v);
      }
    }

    // Skip records from the previous snapshot (stat-only memos of files that
    // were inspected and rejected on content). Honoured only while the file's
    // stat metadata is unchanged; a forced rebuild forgets them.
    const existingSkipped: Record<string, SkippedFileRecord> =
      existingIndex && existingIndex.skipped && typeof existingIndex.skipped === "object"
        ? existingIndex.skipped
        : (Object.create(null) as Record<string, SkippedFileRecord>);

    const indexedFiles = Object.create(null) as Record<string, IndexedFile>;
    const symbolIndex = Object.create(null) as Record<string, IndexedSymbol[]>;
    const skipped = Object.create(null) as Record<string, SkippedFileRecord>;
    const modifiedFiles: string[] = [];
    const newFiles: string[] = [];
    let totalFilesSeen = 0;
    const requestedCap =
      options.maxTotalFiles !== undefined && Number.isFinite(options.maxTotalFiles)
        ? options.maxTotalFiles
        : resolveMaxTotalFiles();
    const fileCap = Math.min(Math.max(1, Math.floor(requestedCap)), HARD_MAX_TOTAL_FILES);
    let fileLimitReached = false;
    let depthLimitReached = false;
    let unreadableDirs = 0;

    // Every directory's `.gitignore` / `.ignore`, read once as the walk reaches it and
    // compiled once (REL2-05); the caller's exclude patterns take precedence over them.
    // The walk's own listings say which directories hold an ignore file, so absent ones
    // are not looked up (a realpath per directory and name was a sixth of a refresh).
    const listedIgnoreFiles = new Map<string, string>();
    const ignore = new ProjectIgnoreMatcher(canonicalRoot, {
      extraPatterns: options.excludePatterns,
      readIgnoreFile: (dirRel, name) => {
        const present = listedIgnoreFiles.get(dirRel);
        if (present !== undefined) {
          const key = foldsNameCase ? name.toLowerCase() : name;
          if (!present.split("\n").includes(key)) return null;
        }
        return readIgnoreFileWithinRoot(canonicalRoot, dirRel, name);
      },
    });
    const rules = loadProjectRules(canonicalRoot);
    /** Files whose content was read and extracted in this build. */
    const extractedFiles = new Set<string>();

    const visitedDirs = new Set<string>();
    visitedDirs.add(normalizePathForIdentity(canonicalRoot));

    function scanDir(dirPath: string, depth: number, canonicalDir: string): void {
      // Every early exit below leaves part of the tree unvisited; each one is
      // recorded in the scan summary so a partial scan is never reported as
      // complete.
      if (depth > MAX_TRAVERSAL_DEPTH) {
        depthLimitReached = true;
        return;
      }
      if (totalFilesSeen >= fileCap) {
        fileLimitReached = true;
        return;
      }

      let entries: fs.Dirent[];
      try {
        // Listed through the canonical path, so a link swapped in after it was judged
        // is not followed (for an ordinary directory the two paths are the same).
        entries = fs.readdirSync(canonicalDir, { withFileTypes: true });
      } catch {
        unreadableDirs++;
        return; // Unreadable directory
      }
      listedIgnoreFiles.set(
        toPosixRel(path.relative(canonicalRoot, dirPath)),
        ignoreFilesKey(entries.map((e) => e.name))
      );

      for (const entry of entries) {
        if (totalFilesSeen >= fileCap) {
          // Entries that would have been excluded anyway do not make the
          // scan partial; anything else left unvisited does.
          if (DEFAULT_EXCLUDED_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
          fileLimitReached = true;
          break;
        }

        const fullPath = path.join(dirPath, entry.name);
        const relPath = toPosixRel(path.relative(canonicalRoot, fullPath));

        // Security boundary check: ensure real path is within canonicalRoot.
        // Only a symlink (a junction counts as one) can lead somewhere else, so
        // only its target is resolved. A real entry of a directory already
        // verified to be inside the root is inside it too, and its canonical
        // path is the parent's canonical path plus its own name: realpathSync
        // on every entry was the dominant cost of a build on Windows.
        const isLink = entry.isSymbolicLink();
        let entryCanonical: string;
        if (isLink) {
          try {
            entryCanonical = fs.realpathSync(fullPath);
          } catch (err: unknown) {
            // A dangling link (ENOENT) has nothing behind it to index. Any
            // other failure (loop, permission, a junction Windows will not
            // resolve) hides content that may exist, so the scan is partial.
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadableDirs++;
            continue;
          }
          if (relativeWithinRoot(canonicalRoot, entryCanonical) === null) {
            // Path traversal attempt or symlink pointing outside project root
            continue;
          }
        } else {
          entryCanonical = path.join(canonicalDir, entry.name);
        }

        let isDir = entry.isDirectory();
        let isFile = entry.isFile();
        if (isLink) {
          try {
            const stat = fs.statSync(entryCanonical);
            isDir = stat.isDirectory();
            isFile = stat.isFile();
          } catch (err: unknown) {
            if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") unreadableDirs++;
            continue; // Dangling symlink (or one whose target cannot be inspected)
          }
        }
        if (!isDir && !isFile) continue;

        // The shared policy judges the entry by its own name and, for a link, by where it
        // resolves (SEC2-02): a link named `docs` that leads to `.git`, `node_modules`, a
        // hidden or ignored folder, or a credential file is refused like the target itself.
        const allowed = (kind: "file" | "dir") =>
          evaluateWalkEntry({
            canonicalRoot,
            relPath,
            name: entry.name,
            isSymlink: isLink,
            canonical: entryCanonical,
            kind,
            ignore,
          }).allowed;

        if (isDir) {
          if (!allowed("dir")) continue;

          const normDir = normalizeCanonicalForIdentity(entryCanonical);
          if (visitedDirs.has(normDir)) continue; // Symlink loop prevention
          visitedDirs.add(normDir);

          scanDir(fullPath, depth + 1, entryCanonical);
        } else if (isFile) {
          totalFilesSeen++;
          // The scan is synchronous, so no timer can fire during it: keep the
          // project lock fresh from here (cheap, rate-limited inside `touch`).
          lock.touch();

          if (!allowed("file")) continue;
          if (isBinaryFile(entry.name) || isBinaryFile(path.basename(entryCanonical))) continue;

          let stat: fs.Stats;
          try {
            stat = fs.statSync(entryCanonical);
          } catch {
            continue;
          }

          if (stat.size > MAX_FILE_SIZE_BYTES) continue; // Skip oversized files

          const mtimeMs = stat.mtimeMs;
          const ctimeMs = stat.ctimeMs;
          const cached = existingFiles[relPath];

          // Check if file is unchanged (comparing mtime, ctime, and size)
          const statUnchanged =
            cached &&
            cached.mtimeMs === mtimeMs &&
            cached.sizeBytes === stat.size &&
            (cached.ctimeMs === undefined || ctimeMs === undefined || cached.ctimeMs === ctimeMs);
          const isUnchanged = statUnchanged && extractorCurrent;

          if (isUnchanged) {
            deletedCandidates.delete(relPath);
            // Migrate legacy Windows keys/paths to POSIX on reuse.
            if (cached.relativePath !== relPath) {
              cached.relativePath = relPath;
              for (const s of cached.symbols) {
                s.filePath = relPath;
                s.location.filePath = relPath;
              }
              for (const d of cached.dependencies) {
                d.sourceFile = relPath;
              }
            }
            indexedFiles[relPath] = cached;
            // Add to symbolIndex
            for (const sym of cached.symbols) {
              if (
                !Object.prototype.hasOwnProperty.call(symbolIndex, sym.name) ||
                !Array.isArray(symbolIndex[sym.name])
              ) {
                symbolIndex[sym.name] = [];
              }
              symbolIndex[sym.name].push(sym);
            }
            continue;
          }

          // A file rejected on content in an earlier build is not re-read while
          // its stat metadata is unchanged (it is not "new", just skipped).
          const prevSkip = Object.prototype.hasOwnProperty.call(existingSkipped, relPath)
            ? existingSkipped[relPath]
            : undefined;
          if (skipRecordMatches(prevSkip, stat)) {
            skipped[relPath] = prevSkip as SkippedFileRecord;
            continue;
          }

          const recordSkip = (reason: SkipReason): void => {
            skipped[relPath] = {
              reason,
              sizeBytes: stat.size,
              mtimeMs,
              ...(ctimeMs !== undefined ? { ctimeMs } : {}),
              ...(reason === "unreadable" ? { recordedAtMs: Date.now() } : {}),
            };
          };

          // File is new or modified; read and process
          // Read through the canonical path with the open file checked against it, so a
          // link swapped in after the checks above is never followed.
          let content: string;
          try {
            const read = readVerifiedFile(entryCanonical, MAX_FILE_SIZE_BYTES, {
              root: canonicalRoot,
            });
            if (!read.ok) {
              if (read.reason === "too_large" || read.reason === "not_file") continue;
              recordSkip("unreadable"); // missing, or replaced while being read: retried later
              continue;
            }
            const buf = read.buf;
            if (isBinaryFile(entry.name, buf)) {
              recordSkip("binary_content");
              continue;
            }
            content = buf.toString("utf-8");
          } catch {
            recordSkip("unreadable");
            continue;
          }

          if (isSensitiveContent(content)) {
            recordSkip("sensitive_content");
            continue;
          }

          const sha256 = crypto.createHash("sha256").update(content).digest("hex");
          const language = detectLanguage(entry.name);
          const isTest =
            relPath.includes("test") ||
            relPath.includes("spec") ||
            entry.name.endsWith(".test.ts") ||
            entry.name.endsWith(".spec.ts");
          const isConfig = entry.name.includes("config") || entry.name.startsWith(".");
          const isDoc = language === "markdown" || relPath.includes("doc");

          if (cached) {
            deletedCandidates.delete(relPath);
            if (!statUnchanged) modifiedFiles.push(relPath);
          } else {
            newFiles.push(relPath);
          }

          extractedFiles.add(relPath);
          const { symbols, dependencies } = extractSymbolsAndDeps(content, relPath, language);
          // A trailing newline ends the last line; it does not start another.
          const lineCount =
            content.length === 0
              ? 0
              : content.split("\n").length - (content.endsWith("\n") ? 1 : 0);

          const indexedFile: IndexedFile = {
            relativePath: relPath,
            canonicalPath: entryCanonical,
            sizeBytes: stat.size,
            mtimeMs,
            ctimeMs,
            sha256,
            language,
            lineCount,
            symbols,
            dependencies,
            isTest,
            isConfig,
            isDoc,
          };

          indexedFiles[relPath] = indexedFile;

          for (const sym of symbols) {
            if (
              !Object.prototype.hasOwnProperty.call(symbolIndex, sym.name) ||
              !Array.isArray(symbolIndex[sym.name])
            ) {
              symbolIndex[sym.name] = [];
            }
            symbolIndex[sym.name].push(sym);
          }
        }
      }
    }

    scanDir(canonicalRoot, 0, canonicalRoot);

    // Import targets depend on which other files exist, so a reused cache entry's
    // answers can change when a target is added or deleted elsewhere. A full build
    // resolves every file; an incremental one resolves the files it re-read and the files
    // whose imports could name an added or removed path (`importResolutionScope`), and
    // keeps the proven-unchanged answers of the rest.
    const indexedRels = Object.keys(indexedFiles);
    const pythonLayout = buildPythonLayout(canonicalRoot, indexedRels);
    const rustCrates = buildRustCrates(canonicalRoot, indexedRels);
    const goModules = buildGoModules(canonicalRoot, indexedRels);
    const layoutSignature = resolutionLayoutSignature(
      canonicalRoot,
      pythonLayout,
      rustCrates,
      goModules
    );
    const scope = importResolutionScope({
      projectId: meta.id,
      existingIndex,
      extractorCurrent,
      layoutSignature,
      indexedFiles,
      extracted: extractedFiles,
      added: newFiles,
      removed: Array.from(deletedCandidates.keys()),
    });
    resolveAllDependencies(
      indexedFiles,
      buildAliasLookup(canonicalRoot, indexedRels),
      pythonLayout.roots,
      { rustCrates, go: goModules, pythonPackages: pythonLayout.packageDirs },
      scope.files
        ? {
            shouldResolve: (rel, dep) =>
              (scope.files as Set<string>).has(rel) || dep.resolvedPaths !== undefined,
          }
        : {}
    );
    lastResolution = {
      mode: scope.files ? "incremental" : "full",
      filesResolved: scope.files ? scope.files.size : indexedRels.length,
      reason: scope.reason,
    };

    // Rename and deletion detection: one pass over the deletion candidates
    // keyed by content hash (first candidate in scan order wins, as before).
    const renamedFiles: Array<{ from: string; to: string }> = [];
    const addedFiles: string[] = [];
    const deletedByContent = new Map<string, string[]>();
    for (const [oldRel, oldFile] of deletedCandidates.entries()) {
      const key = `${oldFile.sha256}:${oldFile.sizeBytes}`;
      const bucket = deletedByContent.get(key);
      if (bucket) bucket.push(oldRel);
      else deletedByContent.set(key, [oldRel]);
    }

    for (const newRel of newFiles) {
      const newFile = indexedFiles[newRel];
      let matchedOldRel: string | null = null;
      if (newFile) {
        const bucket = deletedByContent.get(`${newFile.sha256}:${newFile.sizeBytes}`);
        while (bucket && bucket.length > 0 && matchedOldRel === null) {
          const candidate = bucket.shift() as string;
          if (deletedCandidates.has(candidate)) matchedOldRel = candidate;
        }
      }

      if (matchedOldRel) {
        renamedFiles.push({ from: matchedOldRel, to: newRel });
        deletedCandidates.delete(matchedOldRel);
      } else {
        addedFiles.push(newRel);
      }
    }

    const deletedFiles = Array.from(deletedCandidates.keys());
    const skippedByReason: Partial<Record<SkipReason, number>> = {};
    for (const rec of Object.values(skipped)) {
      skippedByReason[rec.reason] = (skippedByReason[rec.reason] ?? 0) + 1;
    }
    const scan: ScanSummary = {
      complete: !fileLimitReached && !depthLimitReached && unreadableDirs === 0,
      fileLimitReached,
      fileLimit: fileCap,
      depthLimitReached,
      unreadableDirs,
      skippedByReason,
    };
    const changes: IndexChangeSet = {
      added: addedFiles,
      modified: modifiedFiles,
      renamed: renamedFiles,
      deleted: deletedFiles,
      isStale: false,
      skippedCount: Object.keys(skipped).length,
    };

    // Calculate total tokens estimate from file sizes
    let totalTokens = 0;
    for (const file of Object.values(indexedFiles)) {
      totalTokens += Math.max(1, Math.ceil(file.sizeBytes / 4));
    }

    const nowIso = new Date().toISOString();
    // One shared snapshot id for this build: stamped on the embedded meta
    // and the top-level index so saveProjectIndex can pair both
    // persistence copies unambiguously (timestamps alone are not robust).
    const snapshotId = newProjectIncarnation();
    rememberResolutionLayout(meta.id, nowIso, layoutSignature);
    const updatedMeta: ProjectMeta = {
      ...meta,
      // A rebuild normalizes the schema: a persisted snapshot with an
      // unknown future version is recovered into the version this build
      // writes, so consistency can converge instead of failing forever.
      schemaVersion: SCHEMA_VERSION,
      lastIndexedAt: nowIso,
      status: "ready",
      fileCount: Object.keys(indexedFiles).length,
      symbolCount: Object.keys(symbolIndex).length,
      lastError: null,
      snapshotId,
    };

    const projectIndex: ProjectIndex = {
      meta: updatedMeta,
      files: indexedFiles,
      symbolIndex,
      rules,
      totalTokensEstimated: totalTokens,
      generatedAt: nowIso,
      scanStartedAt,
      changes,
      skipped,
      scan,
      extractorVersion: EXTRACTOR_VERSION,
      snapshotId,
    };

    // A dry-run build is a validation candidate only: it must never become
    // the active graph before the caller validates it. Skip persistence so
    // an invalid candidate can never be observed by concurrent readers or
    // survive a crash between save and validation.
    if (!options.dryRun) {
      // A build slow enough to lose its lock (hung for minutes) must not
      // publish over whatever the new owner wrote.
      if (!lock.isHeld()) {
        throw new Error(`Index lock for project ${meta.name} was lost during the build`);
      }
      saveProjectIndex(meta.id, projectIndex);
    }
    return projectIndex;
  } catch (err: unknown) {
    const errMsg = safeErrorMessage(err);
    if (!options.dryRun) {
      // Dual-copy status update (meta.json + embedded index meta) so
      // freshness readers never disagree after a failure.
      markProjectGraphStatus(meta.id, "failed", errMsg, { lockHeld: true });
    }
    throw err;
  } finally {
    lock.release();
  }
}
