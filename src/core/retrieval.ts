import fs from "fs";
import path from "path";
import crypto from "crypto";
import type {
  ProjectIndex,
  IndexedFile,
  IndexedSymbol,
  IndexedDependency,
  ContextOmission,
} from "./types";
import { estimateTokens, truncateToTokenBudget, type TokenizerFunction } from "./tokenCounter";
import { extractSearchTokens } from "./classifier";
import { dependencyTargets } from "./importResolver";
import { isBinaryFile } from "./indexer";
import {
  classifyRelPath,
  classifyResolvedRelPath,
  isSensitiveContent,
  isSensitiveFileName,
  readVerifiedFile,
  redactSecretsDetailed,
  relativeWithinRoot,
} from "./securityPolicy";
import {
  getReverseImports,
  getSymbolNameTable,
  splitIdentifier,
  stemWord,
  type SymbolNameTable,
} from "./indexDerived";

export interface LineRange {
  startLine: number;
  endLine: number;
}

/** One ranked symbol for a query: why it matched and how strongly. */
export interface SymbolHit {
  symbol: IndexedSymbol;
  score: number;
  /** Query words (stemmed) that aligned with words of the symbol name. */
  matchedWords: string[];
  /** The symbol name is itself a query token (e.g. `estimateTokens` typed as written). */
  exactName: boolean;
}

/** A candidate file ranked from index data only (no disk access). */
export interface RankedFile {
  file: IndexedFile;
  score: number;
  /** Matched symbols in discovery order (deduplicated, capped). */
  matchedSymbols: IndexedSymbol[];
  /** Best-scored symbols first. */
  symbolHits: SymbolHit[];
  matchedDeps: IndexedDependency[];
  /** Query tokens found in the file path. */
  pathMatches: string[];
  matchedTokenCount: number;
}

export interface ScoredFileMatch extends RankedFile {
  startLine?: number;
  endLine?: number;
  snippet?: string;
  /** Other line ranges worth reading (metadata only; read them with kai_read_range). */
  moreRanges?: Array<LineRange & { symbol: string }>;
  /** True when the live file differs from the indexed snapshot (line numbers may have shifted). */
  changedSinceIndex?: boolean;
  /** Set for neighbours added by `expandNeighbors`, e.g. `caller of formatMoney`. They have no ranking score. */
  relation?: string;
}

export interface RetrievalResult {
  matchedFiles: ScoredFileMatch[];
  matchedSymbols: IndexedSymbol[];
  dependencies: IndexedDependency[];
  /** At most MAX_OMISSIONS entries; see `omissionsTotal` for the real count. */
  omissions: ContextOmission[];
  omissionsTotal: number;
  /** Files that matched at all, before budgets. */
  candidateCount: number;
  usedTokens: number;
  staleFiles: string[];
}

// Bounds for per-query match accumulation. Symbol tables are unbounded
// (generated files can export thousands of symbols), and the per-file
// matchedSymbols dedup scan below is linear — without a cap, one
// pathological file turns retrieval quadratic. Consumers only read the top
// entries, so capping changes nothing for realistic inputs. Insertion order
// is preserved, keeping results deterministic.
const MAX_MATCHED_SYMBOLS_PER_FILE = 500;
const MAX_RANKED_SYMBOLS = 1000;
const MAX_SYMBOL_HITS_PER_FILE = 8;
const MAX_MATCHED_DEPS = 200;
export const MAX_OMISSIONS = 25;

/** Path/import credit kept by words that only exist because an anchoring identifier was split. */
const ANCHORED_PART_WEIGHT = 0.25;

/**
 * Relevance floor (fraction of the best score) once the query is anchored on an
 * exact symbol, replacing a lower caller-supplied floor. Applies only where the
 * caller already opted into early stopping (`minScoreRatio` > 0).
 */
export const ANCHORED_MIN_SCORE_RATIO = 0.5;

/**
 * A file anchors a query that names no symbol only when it clearly stands out:
 * its score is at least this multiple of the runner-up's and at least
 * `FILE_ANCHOR_MIN_SCORE` (about one real path or rare-word match). Starting
 * points tuned on a synthetic fixture, not optima.
 */
export const FILE_ANCHOR_DOMINANCE = 1.5;
export const FILE_ANCHOR_MIN_SCORE = 20;

/** A source range is whole-file below this many lines. */
const SMALL_FILE_LINES = 60;
const SNIPPET_CONTEXT_BEFORE = 3;
const MAX_SNIPPET_LINES = 60;
const MAX_MERGED_SNIPPET_LINES = 100;
const MERGE_GAP_LINES = 3;
const HEAD_LINES = 80;
const MAX_MORE_RANGES = 3;
export const MAX_INDEXED_FILE_BYTES = 512 * 1024;

const COMMON_TASK_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "into",
  "that",
  "this",
  "what",
  "where",
  "when",
  "how",
  "write",
  "read",
  "make",
  "create",
  "does",
  "explain",
  "implement",
  "unit",
  "test",
  "tests",
  "some",
  "have",
  "more",
  "also",
  "been",
  "were",
  "will",
  "would",
  "should",
  "could",
  "why",
]);

/** Kinds that name real units of code outrank loose values when names tie. */
const KIND_WEIGHT: Record<IndexedSymbol["kind"], number> = {
  function: 1,
  class: 1,
  interface: 1,
  type: 0.9,
  module: 0.8,
  constant: 0.7,
  variable: 0.5,
};

/**
 * Checks if a relative path looks like a credential or secret file: its name is on the
 * shared policy's list, or it lies inside a credential / VCS directory (`.ssh`, `.git`).
 */
export function isPotentialSecretPath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  if (isSensitiveFileName(normalized.split("/").pop() || "")) return true;
  const verdict = classifyRelPath(normalized, "file");
  return !verdict.allowed && verdict.reason === "sensitive";
}

export function estimateOmissionTokens(sizeBytes: number): number {
  return Math.max(1, Math.ceil(sizeBytes / 4));
}

// ---------------------------------------------------------------------------
// Safe source reading (shared by retrieval and kai_read_range)
// ---------------------------------------------------------------------------

export type SourceReadStatus =
  | "ok"
  | "not_indexed" // path is not an indexed file (never read)
  | "untrusted" // secret-looking path/content, or escapes the project root
  | "missing" // indexed file no longer exists on disk
  | "not_file"
  | "too_large"
  | "binary";

export interface SourceRead {
  status: SourceReadStatus;
  /**
   * The live content with secret values replaced by `<redacted>` (`redactSecrets`): every
   * snippet, excerpt and range is cut from this, never from the raw bytes. Line numbers are
   * those of the file.
   */
  content?: string;
  /** 1-based lines of `content` on which a secret value was replaced (absent when none). */
  redactedLines?: number[];
  /** sha256 of the live content (the indexed hash when stat metadata is unchanged). */
  contentHash?: string;
  /** Live bytes differ from the indexed snapshot. */
  changedSinceIndex?: boolean;
  sizeBytes?: number;
  reason?: string;
}

/**
 * Read an *indexed* file's live content with every protection retrieval has:
 * secret-path screening, lexical and realpath root confinement (symlink
 * escapes), regular-file and size checks, binary detection, and secret-content
 * screening. A path that is not in the index is never read. What is returned has its
 * secret values redacted (S1); hashes are of the bytes on disk.
 */
export function readIndexedSource(index: ProjectIndex, relPath: string): SourceRead {
  const norm = relPath.replace(/\\/g, "/");
  const file = Object.prototype.hasOwnProperty.call(index.files, norm)
    ? index.files[norm]
    : Object.prototype.hasOwnProperty.call(index.files, relPath)
      ? index.files[relPath]
      : undefined;
  if (!file) return { status: "not_indexed" };

  // The shared policy, on the indexed path: this reader also backs symbol lookups and
  // search snippets, which never pass through the file-argument validation, so a
  // hand-edited or older index naming e.g. `.npmrc`, `service-account.json` or a file
  // under `.git/` or `node_modules/` must not be readable.
  const asIndexed = classifyRelPath(file.relativePath, "file");
  if (!asIndexed.allowed) {
    return {
      status: "untrusted",
      reason:
        asIndexed.reason === "sensitive"
          ? "path looks like a credential file"
          : "path is in an excluded folder",
    };
  }

  try {
    const joined = path.join(index.meta.canonicalPath, file.relativePath);
    const lexicalBase = path.resolve(index.meta.canonicalPath);
    const lexicalTarget = path.resolve(joined);
    if (lexicalTarget !== lexicalBase && !lexicalTarget.startsWith(lexicalBase + path.sep)) {
      return { status: "untrusted", reason: "path escapes the project root" };
    }

    let realBase: string;
    let realTarget: string;
    try {
      realBase = fs.realpathSync(index.meta.canonicalPath);
      realTarget = fs.realpathSync(joined);
    } catch {
      return { status: "missing" };
    }
    // ...and on where it resolves: a link must stay inside the project and lead to
    // something the walk itself would index (SEC2-02/SEC2-04).
    const targetRel = relativeWithinRoot(realBase, realTarget);
    if (targetRel === null) {
      return { status: "untrusted", reason: "path resolves outside the project root" };
    }
    // Reached through a link (the file, or a folder above it): the place it really is is
    // judged with the project's ignore rules too, as the walk does (S4).
    const resolved =
      targetRel === file.relativePath
        ? classifyRelPath(targetRel, "file")
        : classifyResolvedRelPath(realBase, targetRel, "file");
    if (!resolved.allowed) {
      return {
        status: "untrusted",
        reason:
          resolved.reason === "sensitive"
            ? "path resolves to a credential file"
            : resolved.reason === "ignored"
              ? "path resolves to a file the project ignores"
              : "path resolves into an excluded folder",
      };
    }

    // Opened and checked against the resolved path, so a link swapped in meanwhile is
    // refused instead of followed.
    const read = readVerifiedFile(realTarget, MAX_INDEXED_FILE_BYTES, { root: realBase });
    if (!read.ok) {
      if (read.reason === "not_file") return { status: "not_file" };
      if (read.reason === "too_large") return { status: "too_large", sizeBytes: read.stat?.size };
      if (read.reason === "changed") {
        return { status: "untrusted", reason: "file changed while being read" };
      }
      return { status: "missing" };
    }
    const stat = read.stat;
    const buf = read.buf;
    if (isBinaryFile(file.relativePath, buf)) return { status: "binary", sizeBytes: stat.size };
    const content = buf.toString("utf-8");
    if (isSensitiveContent(content)) {
      return {
        status: "untrusted",
        reason: "content looks like a credential",
        sizeBytes: stat.size,
      };
    }

    // Staleness fast path: the indexer reuses cache entries on this exact
    // size+mtime(+ctime) predicate, so a match means the bytes are unchanged
    // since indexing and the sha256 pass can be skipped. Any mismatch falls
    // through to the full hash, which stays the ground truth.
    const statMatchesIndex =
      stat.size === file.sizeBytes &&
      stat.mtimeMs === file.mtimeMs &&
      (file.ctimeMs === undefined || stat.ctimeMs === undefined || stat.ctimeMs === file.ctimeMs);
    let contentHash: string;
    let changed = false;
    if (statMatchesIndex && file.sha256) {
      contentHash = file.sha256;
    } else {
      contentHash = crypto.createHash("sha256").update(content).digest("hex");
      changed = !!file.sha256 && contentHash !== file.sha256;
    }
    const redacted = redactSecretsDetailed(content, { path: file.relativePath });
    return {
      status: "ok",
      content: redacted.text,
      ...(redacted.lines.length > 0 ? { redactedLines: redacted.lines } : {}),
      contentHash,
      changedSinceIndex: changed,
      sizeBytes: stat.size,
    };
  } catch {
    return { status: "missing" };
  }
}

// ---------------------------------------------------------------------------
// Ranking (index data only)
// ---------------------------------------------------------------------------

export interface RankResult {
  ranked: RankedFile[];
  /** Best-scored symbols across the project, capped at MAX_RANKED_SYMBOLS. */
  matchedSymbols: IndexedSymbol[];
  dependencies: IndexedDependency[];
  queryTokens: string[];
  /**
   * Set when the query names an indexed symbol outright (an identifier typed in
   * full) and a top-ranked file defines it. Files that match only on that
   * identifier's split words are then supplementary, not co-equal candidates, and
   * the defining file is where neighbour expansion starts.
   */
  anchor?: { name: string; filePath: string };
  /**
   * Set only when there is no symbol anchor: the top-ranked file, when it
   * dominates the runner-up (`FILE_ANCHOR_DOMINANCE`). It names no symbol, so only
   * neighbours that need none (tests that import it, the definitions it imports)
   * can be added around it.
   */
  fileAnchor?: { filePath: string };
}

function prepareQueryTokens(query: string): {
  queryTokens: string[];
  primaryTokens: string[];
  intentHints: ReturnType<typeof extractSearchTokens>["intentHints"];
} {
  const safeQuery = (query || "").slice(0, 2000);
  const extracted = extractSearchTokens(safeQuery);
  const rawTokens = safeQuery.toLowerCase().match(/\w+/g) || [];
  let queryTokens = extracted.tokens.filter((t) => t.length > 2);
  if (queryTokens.length === 0 && extracted.tokens.length > 0) {
    queryTokens = extracted.tokens;
  } else if (queryTokens.length === 0 && rawTokens.length > 0) {
    queryTokens = Array.from(new Set(rawTokens));
  }
  // Stop words are dropped from the coverage metrics but kept for fallback matching.
  const nonStop = queryTokens.filter((t) => !COMMON_TASK_STOP_WORDS.has(t));
  return {
    queryTokens,
    primaryTokens: nonStop.length > 0 ? nonStop : queryTokens,
    intentHints: extracted.intentHints,
  };
}

/**
 * Identifiers the user typed in full that name an indexed symbol (`cancelOrder`,
 * `format_money`; a plain word such as "order" does not count, it is
 * indistinguishable from prose). They anchor the query: `names` are the lowercase
 * symbol names, and `parts` the words obtained by splitting them (`cancel`,
 * `order`). Parts are weak evidence: they keep only `ANCHORED_PART_WEIGHT` of their
 * path and import credit, otherwise a route file named `orders.ts` outranks the file
 * that defines `cancelOrder`. A part that also appears standalone in the query
 * keeps its full weight.
 */
function anchorIdentifiers(
  query: string,
  table: SymbolNameTable
): { names: Set<string>; parts: Set<string> } {
  const words = (query || "").slice(0, 2000).match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
  const standalone = new Set(words.map((w) => w.toLowerCase()));
  const names = new Set<string>();
  const parts = new Set<string>();
  for (const w of words) {
    const lower = w.toLowerCase();
    if (!/[a-z0-9][A-Z]|_/.test(w) || !table.byLower.has(lower)) continue;
    const split = splitIdentifier(w);
    if (split.length < 2) continue;
    names.add(lower);
    for (const part of split) if (!standalone.has(part)) parts.add(part);
  }
  return { names, parts };
}

/**
 * Deterministic relevance ranking of indexed files for a query, from index
 * data only. Symbols are scored individually (word-aligned matches weighted by
 * how rare the word is across the project's symbol names, so a common word such
 * as `tokens` cannot outrank the specific `estimateTokens`); a file's symbol
 * score is dominated by its best symbol with diminishing credit for the next
 * two, which keeps many weak matches from piling up.
 */
export function rankCandidates(
  index: ProjectIndex,
  query: string,
  options: { includeTests?: boolean } = {}
): RankResult {
  const includeTests = options.includeTests ?? true;
  const { queryTokens, primaryTokens, intentHints } = prepareQueryTokens(query);

  const table = getSymbolNameTable(index);
  const nameCount = Math.max(1, table.entries.length);
  const queryTokenSet = new Set(queryTokens);
  const primaryQ = Array.from(new Set(primaryTokens)).map((raw) => ({
    raw,
    stem: stemWord(raw),
    stop: COMMON_TASK_STOP_WORDS.has(raw),
    idf: 1 + Math.log((nameCount + 1) / ((table.docFreq.get(stemWord(raw)) ?? 0) + 1)),
  }));
  const primaryCount = Math.max(1, primaryQ.length);
  const anchor = anchorIdentifiers(query, table);
  const anchoredParts = anchor.parts;

  const fileHits = new Map<string, { file: IndexedFile; hits: SymbolHit[] }>();
  const fileMatchedTokens = new Map<string, Set<string>>();
  const fileInfo = new Map<string, RankedFile>();
  const allHits: SymbolHit[] = [];

  const recordTokenMatch = (normPath: string, token: string): void => {
    let set = fileMatchedTokens.get(normPath);
    if (!set) {
      set = new Set<string>();
      fileMatchedTokens.set(normPath, set);
    }
    set.add(token);
  };
  const infoFor = (normPath: string, file: IndexedFile): RankedFile => {
    let info = fileInfo.get(normPath);
    if (!info) {
      info = {
        file,
        score: 0,
        matchedSymbols: [],
        symbolHits: [],
        matchedDeps: [],
        pathMatches: [],
        matchedTokenCount: 0,
      };
      fileInfo.set(normPath, info);
    }
    return info;
  };

  // 1. Symbol matching
  for (const entry of table.entries) {
    const matchedQ = primaryQ.filter((q) => !q.stop && entry.stems.includes(q.stem));
    const exactName = queryTokenSet.has(entry.lower);
    const partial = primaryQ.filter(
      (q) => !q.stop && q.raw.length >= 4 && !matchedQ.includes(q) && entry.lower.includes(q.raw)
    );
    // A name that is itself a stop word ("test", "create") only earns a token credit.
    const stopExact = exactName && COMMON_TASK_STOP_WORDS.has(entry.lower);
    if (matchedQ.length === 0 && partial.length === 0 && !exactName) continue;

    let score = 0;
    if (matchedQ.length > 0) {
      const wordScore = matchedQ.reduce((sum, q) => sum + 8 * q.idf, 0);
      const coverage = matchedQ.length / primaryCount;
      score += wordScore * (0.6 + 0.4 * coverage);
      // The name is wholly made of query words: it *is* the thing being asked about.
      if (entry.stems.length > 1 && matchedQ.length >= entry.stems.length) score += 10;
    }
    // Equal to a query word is a tie-breaker, not a trump card: in a multi-word
    // query one common word (`tokens`) must not beat a name that covers more of
    // the query with rarer words (`estimateTokens`).
    if (exactName) score += stopExact ? 2 : 12;
    score += Math.min(3, partial.length) * 2;
    if (score <= 0) continue;

    for (const sym of entry.symbols) {
      const normKey = sym.filePath.replace(/\\/g, "/");
      const file = Object.prototype.hasOwnProperty.call(index.files, normKey)
        ? index.files[normKey]
        : Object.prototype.hasOwnProperty.call(index.files, sym.filePath)
          ? index.files[sym.filePath]
          : undefined;
      if (!file) continue;
      if (!includeTests && file.isTest) continue;
      const hitScore = (score + (sym.isExported ? 2 : 0)) * (KIND_WEIGHT[sym.kind] ?? 1);
      const hit: SymbolHit = {
        symbol: sym,
        score: hitScore,
        matchedWords: matchedQ.map((q) => q.stem),
        exactName,
      };
      allHits.push(hit);
      let fh = fileHits.get(normKey);
      if (!fh) {
        fh = { file, hits: [] };
        fileHits.set(normKey, fh);
      }
      fh.hits.push(hit);
      for (const q of matchedQ) recordTokenMatch(normKey, q.raw);
      if (exactName) recordTokenMatch(normKey, entry.lower);
      for (const q of partial) recordTokenMatch(normKey, q.raw);
    }
  }

  for (const [normKey, fh] of fileHits) {
    const info = infoFor(normKey, fh.file);
    // Stable order: best score first, then source position.
    fh.hits.sort(
      (a, b) =>
        b.score - a.score ||
        a.symbol.location.line - b.symbol.location.line ||
        a.symbol.name.localeCompare(b.symbol.name)
    );
    const weights = [1, 0.4, 0.2];
    info.score += fh.hits.slice(0, 3).reduce((sum, h, i) => sum + h.score * weights[i], 0);
    info.symbolHits = fh.hits.slice(0, MAX_SYMBOL_HITS_PER_FILE);
    // Discovery order (kept for compatibility), bounded.
    const seen = new Set<string>();
    for (const h of fh.hits) {
      if (info.matchedSymbols.length >= MAX_MATCHED_SYMBOLS_PER_FILE) break;
      const key = `${h.symbol.name}:${h.symbol.location.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      info.matchedSymbols.push(h.symbol);
    }
  }

  // 2. File path and name matching
  for (const [relPath, file] of Object.entries(index.files)) {
    if (!includeTests && file.isTest) continue;

    const normRel = relPath.replace(/\\/g, "/");
    const pathLower = normRel.toLowerCase();
    const baseName = normRel.split("/").pop()?.toLowerCase() ?? normRel.toLowerCase();
    const baseWithoutExt = baseName.replace(/\.[^.]+$/, "");

    let pathScore = 0;
    const pathMatches: string[] = [];
    for (const q of queryTokens) {
      const weight = anchoredParts.has(q) ? ANCHORED_PART_WEIGHT : 1;
      const isStopWord = COMMON_TASK_STOP_WORDS.has(q);
      const isPluralStemMatch =
        (baseWithoutExt.endsWith("s") && baseWithoutExt.slice(0, -1) === q) ||
        (q.endsWith("s") && q.slice(0, -1) === baseWithoutExt);

      if (baseWithoutExt === q || isPluralStemMatch) {
        pathScore += weight * (isStopWord ? 5.0 : 25.0); // Exact or singular/plural filename stem match
        recordTokenMatch(normRel, q);
        pathMatches.push(q);
      } else if (baseName === q) {
        pathScore += weight * (isStopWord ? 4.0 : 20.0);
        recordTokenMatch(normRel, q);
        pathMatches.push(q);
      } else if (baseName.includes(q)) {
        pathScore += weight * (isStopWord ? 1.0 : 6.0); // File name match
        recordTokenMatch(normRel, q);
        pathMatches.push(q);
      } else if (!isStopWord && pathLower.includes(q)) {
        pathScore += weight * 2.0; // Directory match
        recordTokenMatch(normRel, q);
        pathMatches.push(q);
      }
    }

    if (pathScore > 0) {
      const info = infoFor(normRel, file);
      info.score += pathScore;
      info.pathMatches = pathMatches;
    }
  }

  // 3. Dependency matching
  const matchedDeps: IndexedDependency[] = [];
  const seenDeps = new Set<string>();
  for (const file of Object.values(index.files)) {
    if (!includeTests && file.isTest) continue;
    for (const dep of file.dependencies) {
      const specLower = dep.targetSpecifier.toLowerCase();
      for (const q of queryTokens) {
        if (!specLower.includes(q)) continue;
        const depKey = `${dep.sourceFile}:${dep.targetSpecifier}`;
        if (!seenDeps.has(depKey) && matchedDeps.length < MAX_MATCHED_DEPS) {
          seenDeps.add(depKey);
          matchedDeps.push(dep);
        }
        const normSource = file.relativePath.replace(/\\/g, "/");
        const existing = fileInfo.get(normSource);
        if (existing) {
          existing.score += 1.5 * (anchoredParts.has(q) ? ANCHORED_PART_WEIGHT : 1);
          recordTokenMatch(normSource, q);
          if (!existing.matchedDeps.some((d) => d.targetSpecifier === dep.targetSpecifier)) {
            existing.matchedDeps.push(dep);
          }
        }
      }
    }
  }

  // 4. Multi-token coverage boost & intent adjustments
  for (const [normRel, match] of fileInfo.entries()) {
    const matchedSet = fileMatchedTokens.get(normRel);
    const matchedCount = matchedSet ? matchedSet.size : 0;
    match.matchedTokenCount = matchedCount;

    if (primaryTokens.length > 1 && matchedCount > 0) {
      // Conjunction boost: files matching multiple distinct query tokens get up to 2x multiplier
      const coverageRatio = Math.min(1.0, matchedCount / primaryTokens.length);
      match.score *= 1.0 + coverageRatio;
    }

    if (match.file.isTest) {
      if (intentHints.prefersTests) {
        match.score *= 1.3;
      } else {
        match.score *= 0.6; // Don't let test files drown out real implementation
      }
    }
    if (match.file.isConfig && intentHints.prefersConfig) {
      match.score *= 1.8;
    }
  }

  // 5. Deterministic ordering
  const ranked = Array.from(fileInfo.values()).sort(
    (a, b) => b.score - a.score || a.file.relativePath.localeCompare(b.file.relativePath)
  );
  const matchedSymbols = allHits
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.symbol.name.localeCompare(b.symbol.name) ||
        a.symbol.filePath.localeCompare(b.symbol.filePath) ||
        a.symbol.location.line - b.symbol.location.line
    )
    .slice(0, MAX_RANKED_SYMBOLS)
    .map((h) => h.symbol);

  let anchored: RankResult["anchor"];
  if (anchor.names.size > 0) {
    for (const r of ranked.slice(0, 3)) {
      const hit = r.symbolHits.find(
        (h) => h.exactName && anchor.names.has(h.symbol.name.toLowerCase())
      );
      if (hit) {
        anchored = { name: hit.symbol.name, filePath: r.file.relativePath };
        break;
      }
    }
  }

  let fileAnchor: RankResult["fileAnchor"];
  if (!anchored && ranked.length > 0) {
    const [top, second] = ranked;
    if (
      !top.file.isTest &&
      top.score >= FILE_ANCHOR_MIN_SCORE &&
      (!second || top.score >= FILE_ANCHOR_DOMINANCE * second.score)
    ) {
      fileAnchor = { filePath: top.file.relativePath };
    }
  }

  return {
    ranked,
    matchedSymbols,
    dependencies: matchedDeps,
    queryTokens,
    anchor: anchored,
    fileAnchor,
  };
}

/** Short, deterministic explanation of why a file was selected. */
export function describeMatch(match: RankedFile): string {
  const parts: string[] = [];
  const top = match.symbolHits[0];
  if (top) {
    const how = top.exactName
      ? "exact name"
      : top.matchedWords.length > 0
        ? `matches ${top.matchedWords.join("+")}`
        : "partial name";
    parts.push(`symbol ${top.symbol.name} (${how})`);
    if (match.symbolHits.length > 1) parts.push(`+${match.symbolHits.length - 1} more symbol(s)`);
  }
  if (match.pathMatches.length > 0) {
    parts.push(`path matches ${Array.from(new Set(match.pathMatches)).slice(0, 3).join(", ")}`);
  }
  if (match.matchedDeps.length > 0) {
    parts.push(`imports ${match.matchedDeps[0].targetSpecifier}`);
  }
  return parts.length > 0 ? parts.join("; ") : "weak lexical match";
}

// ---------------------------------------------------------------------------
// Range selection
// ---------------------------------------------------------------------------

export interface RangeSelection {
  primary: LineRange;
  primarySymbol?: IndexedSymbol;
  more: Array<LineRange & { symbol: string }>;
  wholeFile: boolean;
}

/** Declaration range of a symbol, clamped to the file, with a little leading context. */
function symbolRange(sym: IndexedSymbol, lineCount: number): LineRange {
  const start = Math.max(1, sym.location.line - SNIPPET_CONTEXT_BEFORE);
  const declEnd = sym.location.endLine ?? Math.min(lineCount, sym.location.line + 45);
  const end = Math.min(lineCount, Math.max(declEnd, sym.location.line));
  return { startLine: start, endLine: end };
}

/**
 * Pick what to read from a ranked file: the declaration of its best-scored
 * symbol (not simply the first one found), widened to include nearby
 * high-scoring symbols whose ranges overlap or touch it, bounded in lines.
 * Other worthwhile ranges are reported as metadata only.
 */
export function selectRanges(
  hits: readonly SymbolHit[],
  lineCount: number,
  wholeFileOk: boolean
): RangeSelection {
  const total = Math.max(1, lineCount);
  if (wholeFileOk && total <= SMALL_FILE_LINES) {
    return {
      primary: { startLine: 1, endLine: total },
      primarySymbol: hits[0]?.symbol,
      more: [],
      wholeFile: true,
    };
  }
  if (hits.length === 0) {
    return {
      primary: { startLine: 1, endLine: Math.min(total, HEAD_LINES) },
      more: [],
      wholeFile: total <= HEAD_LINES,
    };
  }

  const best = hits[0];
  let primary = symbolRange(best.symbol, total);
  let capped = false;
  if (primary.endLine - primary.startLine + 1 > MAX_SNIPPET_LINES) {
    primary = { startLine: primary.startLine, endLine: primary.startLine + MAX_SNIPPET_LINES - 1 };
    capped = true;
  }

  const more: Array<LineRange & { symbol: string }> = [];
  const floor = best.score * 0.4;
  for (const hit of hits.slice(1)) {
    if (hit.score < floor) continue;
    const r = symbolRange(hit.symbol, total);
    const touches =
      r.startLine <= primary.endLine + MERGE_GAP_LINES &&
      r.endLine >= primary.startLine - MERGE_GAP_LINES;
    if (touches && !capped) {
      const merged = {
        startLine: Math.min(primary.startLine, r.startLine),
        endLine: Math.max(primary.endLine, r.endLine),
      };
      if (merged.endLine - merged.startLine + 1 <= MAX_MERGED_SNIPPET_LINES) {
        primary = merged;
        continue;
      }
    }
    // Skip a range already covered by the primary or by a kept secondary.
    const covered =
      (r.startLine >= primary.startLine && r.endLine <= primary.endLine) ||
      more.some((m) => r.startLine >= m.startLine && r.endLine <= m.endLine);
    if (!covered && more.length < MAX_MORE_RANGES) {
      more.push({ ...r, symbol: hit.symbol.name });
    }
  }
  more.sort((a, b) => a.startLine - b.startLine);
  return { primary, primarySymbol: best.symbol, more, wholeFile: false };
}

/** Rough source-token estimate for a line range without reading the file (bytes / 4, proportional). */
export function estimateRangeTokens(file: IndexedFile, range: LineRange): number {
  const lines = file.lineCount && file.lineCount > 0 ? file.lineCount : 0;
  if (lines === 0) return estimateOmissionTokens(file.sizeBytes);
  const span = Math.max(1, Math.min(lines, range.endLine) - Math.max(1, range.startLine) + 1);
  return Math.max(1, Math.ceil((file.sizeBytes * (span / lines)) / 4));
}

// ---------------------------------------------------------------------------
// Retrieval (ranking + safe source snippets under a token budget)
// ---------------------------------------------------------------------------

export interface SnippetRead {
  status: SourceReadStatus;
  snippet?: string;
  startLine?: number;
  endLine?: number;
  /** Token estimate of `snippet` (heuristic unless a tokenizer was supplied). */
  tokens?: number;
  /** Full-source hash (or the indexed hash when stat metadata is unchanged). */
  contentHash?: string;
  changedSinceIndex?: boolean;
  moreRanges?: Array<LineRange & { symbol: string }>;
  /** The snippet was cut to fit `remainingTokens`. */
  truncated?: boolean;
  /** Lines of the snippet (file line numbers) on which a secret value was replaced. */
  redactedLines?: number[];
  /** The snippet did not fit `remainingTokens` and was not produced. */
  overBudget?: boolean;
  sizeBytes?: number;
}

/**
 * Read the snippet for one ranked file: the range around its best-scored
 * symbol, bounded by `remainingTokens`. All filesystem protections come from
 * `readIndexedSource`.
 */
export function readSnippet(
  index: ProjectIndex,
  item: RankedFile,
  remainingTokens: number,
  tokenizer?: TokenizerFunction
): SnippetRead {
  const read = readIndexedSource(index, item.file.relativePath);
  if (read.status !== "ok" || read.content === undefined) {
    return { status: read.status, sizeBytes: read.sizeBytes };
  }
  const content = read.content;
  const lines = content.split("\n");
  const selection = selectRanges(item.symbolHits, lines.length, content.length <= 3000);
  const startLine = Math.max(1, Math.min(selection.primary.startLine, lines.length));
  let endLine = Math.max(startLine, Math.min(selection.primary.endLine, lines.length));
  let snippet = lines.slice(startLine - 1, endLine).join("\n");
  let tokens = estimateTokens(snippet, tokenizer).estimatedTokens;
  let truncated = false;

  if (tokens > remainingTokens) {
    // Not enough budget for the whole range: keep a prefix when it is worth
    // having (>150 tokens), otherwise report that it did not fit.
    if (remainingTokens <= 150) {
      return {
        status: "ok",
        overBudget: true,
        tokens,
        startLine,
        endLine,
        contentHash: read.contentHash,
        changedSinceIndex: read.changedSinceIndex || undefined,
        moreRanges: selection.more.length > 0 ? selection.more : undefined,
      };
    }
    const cut = truncateToTokenBudget(snippet, remainingTokens, tokenizer);
    snippet = cut.text;
    tokens = cut.metrics.estimatedTokens;
    truncated = true;
    // Keep the reported range in step with the text actually returned.
    const keptLines = snippet.length === 0 ? 0 : snippet.split("\n").length;
    endLine = Math.max(startLine, startLine + keptLines - 1);
  }

  const redactedLines = (read.redactedLines ?? []).filter((n) => n >= startLine && n <= endLine);
  return {
    status: "ok",
    snippet,
    startLine,
    endLine,
    tokens,
    truncated: truncated || undefined,
    redactedLines: redactedLines.length > 0 ? redactedLines : undefined,
    contentHash: read.contentHash,
    changedSinceIndex: read.changedSinceIndex || undefined,
    moreRanges: selection.more.length > 0 ? selection.more : undefined,
  };
}

export interface ExpansionOptions {
  /** Files that import the anchor's file and mention the anchor symbol. */
  callers?: boolean;
  /** Test files that import the anchor's file. */
  tests?: boolean;
  /**
   * Also expand around a dominant top file when the query names no symbol (tests
   * that import it and the definitions it imports). Never adds callers.
   */
  fileAnchor?: boolean;
}

// Bounds of neighbour expansion. One hop only: no transitive importers, no second anchor.
export const MAX_EXPANDED_CALLERS = 8;
export const MAX_EXPANDED_TESTS = 2;
/** Importers read at most (I/O bound): a barrel imported by thousands of files cannot stall a request. */
export const MAX_EXAMINED_IMPORTERS = 40;
/** Definitions (contracts, validators) imported by a file anchor, at most this many. */
export const MAX_EXPANDED_IMPORTS = 3;
const IMPORT_EXCERPT_LINES = 30;
const CALLER_EXCERPT_LINES = 30;
const TEST_EXCERPT_LINES = 40;

/**
 * Usage excerpt: the first run of occurrences (plus one line of context) that fits `maxLines`.
 * Exported for its unit test (P6: a name with `$` in it).
 */
export function usageExcerpt(
  content: string,
  name: string,
  maxLines: number
): { startLine: number; endLine: number; snippet: string } | undefined {
  const lines = content.split("\n");
  // Escaped: `$` and other regex characters are legal in identifiers (`$foo`, `foo$`).
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const word = new RegExp(`(?<![A-Za-z0-9_$])${literal}(?![A-Za-z0-9_$])`);
  const hits: number[] = [];
  for (let i = 0; i < lines.length; i++) if (word.test(lines[i])) hits.push(i + 1);
  if (hits.length === 0) return undefined;
  const start = Math.max(1, hits[0] - 1);
  let end = Math.min(lines.length, hits[0] + 1);
  for (const h of hits.slice(1)) {
    const candidate = Math.min(lines.length, h + 1);
    if (candidate - start + 1 > maxLines) break;
    end = candidate;
  }
  return { startLine: start, endLine: end, snippet: lines.slice(start - 1, end).join("\n") };
}

/** A file's import block is looked for in its first lines only. */
const IMPORT_SCAN_LINES = 80;

/**
 * How a neighbour uses the anchor symbol: the first run of lines that use it after
 * the file's import block (the import statement itself, a `}` closing a multi-line
 * import and the setup above the first use say nothing about how the symbol is
 * called). Undefined when the file only imports the symbol.
 */
function usageAfterImports(
  content: string,
  name: string,
  maxLines: number
): { startLine: number; endLine: number; snippet: string } | undefined {
  const lines = content.split("\n");
  let codeStart = 0;
  for (let i = 0; i < Math.min(lines.length, IMPORT_SCAN_LINES); i++) {
    if (/^\s*(?:import\b|\}\s*from\b)|\brequire\(/.test(lines[i])) codeStart = i + 1;
  }
  const rest = usageExcerpt(lines.slice(codeStart).join("\n"), name, maxLines);
  if (!rest) return undefined;
  return {
    startLine: rest.startLine + codeStart,
    endLine: rest.endLine + codeStart,
    snippet: rest.snippet,
  };
}

/**
 * Bounded one-hop expansion around the symbol the task names. Neighbours come
 * from the import graph only, never from lexical matching: callers (files that
 * import the anchor's file and really mention the symbol) and tests that import
 * it. Stopping conditions: no anchor, no importers, `MAX_EXPANDED_*`, or the
 * remaining token budget. Neighbours that do not fit are reported as omissions.
 * Each is read through `readIndexedSource`, so secret screening and root
 * confinement apply exactly as for ranked files.
 */
function expandNeighbors(
  index: ProjectIndex,
  anchor: { name?: string; filePath: string },
  expand: ExpansionOptions,
  state: {
    matchedFiles: ScoredFileMatch[];
    seenContentHashes: Set<string>;
    staleFiles: string[];
    addOmission: (o: ContextOmission) => void;
    tokensLeft: number;
    tokenizer?: TokenizerFunction;
  }
): number {
  const present = new Set(state.matchedFiles.map((m) => m.file.relativePath));
  const importers = [...(getReverseImports(index).get(anchor.filePath) ?? [])]
    .filter((rel) => !present.has(rel) && index.files[rel])
    .sort();
  let used = 0;
  let callers = 0;
  let tests = 0;
  let exhausted = false;
  let examined = 0;
  // Importers that were eligible but never delivered or examined (a cap or the
  // budget was reached first). They are not all callers, so they are reported
  // as one summary entry rather than as individual omissions.
  let notShown = 0;
  let notShownTokens = 0;
  const skipUnexamined = (file: IndexedFile): void => {
    notShown++;
    notShownTokens += estimateOmissionTokens(file.sizeBytes);
  };

  for (const rel of importers) {
    const file = index.files[rel];
    const isTest = !!file.isTest;
    // A file anchor has no symbol name to look for, so it never produces callers.
    if (isTest ? !expand.tests : !expand.callers || anchor.name === undefined) continue;
    const limit = isTest ? MAX_EXPANDED_TESTS : MAX_EXPANDED_CALLERS;
    if (exhausted || examined >= MAX_EXAMINED_IMPORTERS || (isTest ? tests : callers) >= limit) {
      skipUnexamined(file);
      continue;
    }
    examined++;

    const read = readIndexedSource(index, rel);
    if (read.status === "missing") {
      state.staleFiles.push(rel);
      continue;
    }
    if (read.status === "untrusted" || read.status === "binary") {
      state.addOmission({
        type: "file",
        identifier: rel,
        reason: "untrusted",
        estimatedTokens: estimateOmissionTokens(file.sizeBytes),
      });
      continue;
    }
    if (read.status !== "ok" || read.content === undefined) continue;
    if (read.changedSinceIndex) state.staleFiles.push(rel);
    if (state.seenContentHashes.has(read.contentHash as string)) continue;

    let excerpt: { startLine: number; endLine: number; snippet: string } | undefined;
    if (isTest) {
      // How the symbol is used when the test mentions it beyond its import; otherwise
      // (and for a file anchor, which names no symbol) the top of the file.
      excerpt =
        anchor.name !== undefined
          ? usageAfterImports(read.content, anchor.name, TEST_EXCERPT_LINES)
          : undefined;
      if (!excerpt) {
        const lines = read.content.split("\n");
        const end = Math.min(lines.length, TEST_EXCERPT_LINES);
        excerpt = { startLine: 1, endLine: end, snippet: lines.slice(0, end).join("\n") };
      }
    } else {
      const name = anchor.name as string;
      excerpt =
        usageAfterImports(read.content, name, CALLER_EXCERPT_LINES) ??
        usageExcerpt(read.content, name, CALLER_EXCERPT_LINES);
    }
    if (!excerpt) continue; // imports the file but never mentions the symbol: not a caller

    const tokens = estimateTokens(excerpt.snippet, state.tokenizer).estimatedTokens;
    if (tokens > state.tokensLeft - used) {
      // A genuine neighbour that did not fit: name it, and stop expanding.
      state.addOmission({
        type: "file",
        identifier: rel,
        reason: "budget_exceeded",
        estimatedTokens: tokens,
      });
      exhausted = true;
      continue;
    }
    state.seenContentHashes.add(read.contentHash as string);
    state.matchedFiles.push({
      file,
      score: 0,
      matchedSymbols: [],
      symbolHits: [],
      matchedDeps: [],
      pathMatches: [],
      matchedTokenCount: 0,
      startLine: excerpt.startLine,
      endLine: excerpt.endLine,
      snippet: excerpt.snippet,
      changedSinceIndex: read.changedSinceIndex || undefined,
      relation: isTest
        ? `test importing ${anchor.filePath}`
        : `caller of ${anchor.name} (${anchor.filePath})`,
    });
    used += tokens;
    if (isTest) tests++;
    else callers++;
  }
  if (notShown > 0) {
    state.addOmission({
      type: "file",
      identifier: `${notShown} more importer(s) of ${anchor.filePath} (not examined: expansion limit or token budget reached)`,
      reason: "budget_exceeded",
      estimatedTokens: notShownTokens,
    });
  }
  if (expand.fileAnchor && anchor.name === undefined && !exhausted) {
    used += expandImportedDefinitions(index, anchor.filePath, {
      ...state,
      tokensLeft: state.tokensLeft - used,
    });
  }
  return used;
}

/**
 * The other half of a file anchor: the definitions the anchor file imports from
 * the project (the contract types, validators and helpers a change to it must
 * respect). For each imported project file the first exported symbol the anchor
 * names is excerpted (at most `IMPORT_EXCERPT_LINES`), not the whole file. Side-effect
 * imports, re-exports, files already present and test files are skipped; one hop, at
 * most `MAX_EXPANDED_IMPORTS`. Everything read goes through `readIndexedSource`.
 */
function expandImportedDefinitions(
  index: ProjectIndex,
  anchorPath: string,
  state: {
    matchedFiles: ScoredFileMatch[];
    seenContentHashes: Set<string>;
    staleFiles: string[];
    addOmission: (o: ContextOmission) => void;
    tokensLeft: number;
    tokenizer?: TokenizerFunction;
  }
): number {
  const anchorFile = index.files[anchorPath];
  if (!anchorFile) return 0;
  const has = (p: string): boolean => Object.prototype.hasOwnProperty.call(index.files, p);
  const present = new Set(state.matchedFiles.map((m) => m.file.relativePath));
  let used = 0;
  let added = 0;
  for (const dep of anchorFile.dependencies) {
    if (added >= MAX_EXPANDED_IMPORTS) break;
    if (dep.importedSymbols.length === 0 || dep.reExportedNames) continue;
    const wanted = new Set(dep.importedSymbols);
    for (const rel of dependencyTargets(dep, anchorPath, has)) {
      if (added >= MAX_EXPANDED_IMPORTS) break;
      const file = has(rel) ? index.files[rel] : undefined;
      if (!file || rel === anchorPath || present.has(rel) || file.isTest) continue;
      const sym = file.symbols.find((s) => s.isExported && wanted.has(s.name));
      if (!sym) continue;

      const read = readIndexedSource(index, rel);
      if (read.status === "missing") {
        state.staleFiles.push(rel);
        continue;
      }
      if (read.status === "untrusted" || read.status === "binary") {
        state.addOmission({
          type: "file",
          identifier: rel,
          reason: "untrusted",
          estimatedTokens: estimateOmissionTokens(file.sizeBytes),
        });
        continue;
      }
      if (read.status !== "ok" || read.content === undefined) continue;
      if (read.changedSinceIndex) state.staleFiles.push(rel);
      if (state.seenContentHashes.has(read.contentHash as string)) continue;

      const lines = read.content.split("\n");
      const startLine = Math.min(sym.location.line, lines.length);
      const endLine = Math.min(
        lines.length,
        sym.location.endLine ?? startLine,
        startLine + IMPORT_EXCERPT_LINES - 1
      );
      const snippet = lines.slice(startLine - 1, endLine).join("\n");
      const tokens = estimateTokens(snippet, state.tokenizer).estimatedTokens;
      if (tokens > state.tokensLeft - used) {
        state.addOmission({
          type: "file",
          identifier: rel,
          reason: "budget_exceeded",
          estimatedTokens: tokens,
        });
        return used;
      }
      state.seenContentHashes.add(read.contentHash as string);
      present.add(rel);
      state.matchedFiles.push({
        file,
        score: 0,
        matchedSymbols: [],
        symbolHits: [],
        matchedDeps: [],
        pathMatches: [],
        matchedTokenCount: 0,
        startLine,
        endLine,
        snippet,
        changedSinceIndex: read.changedSinceIndex || undefined,
        relation: `${sym.name} imported by ${anchorPath}`,
      });
      used += tokens;
      added++;
    }
  }
  return used;
}

/**
 * Deterministic relevance search over indexed symbols, file paths and
 * dependencies, returning source snippets chosen around each file's best
 * symbol and bounded by a token budget.
 */
export function retrieveContext(
  index: ProjectIndex,
  query: string,
  options: {
    tokenBudget?: number;
    fileBudget?: number;
    includeTests?: boolean;
    tokenizer?: TokenizerFunction;
    /**
     * Stop once a file scores below this fraction of the best match (0 = off).
     * Skipped files are reported as `low_relevance`, not silently dropped.
     */
    minScoreRatio?: number;
    /** Files kept regardless of `minScoreRatio`, so a weak top match still gets neighbours. */
    minFiles?: number;
    /**
     * Add callers / tests of the symbol the query names after the ranked files
     * (see `expandNeighbors`). Off by default: callers that pass an explicit
     * budget keep the plain ranked list.
     */
    expand?: ExpansionOptions;
  } = {}
): RetrievalResult {
  // Non-finite budgets (NaN, ±Infinity) fall back to the default instead of
  // silently voiding the bound below (comparisons against NaN are always
  // false, which would invert the include/omit decisions).
  const rawTokenBudget = options.tokenBudget ?? 3500;
  const tokenBudget = Math.min(
    Math.max(Number.isFinite(rawTokenBudget) ? rawTokenBudget : 3500, 200),
    20000
  );
  const rawFileBudget = options.fileBudget ?? 8;
  const fileBudget = Math.min(
    Math.max(Number.isFinite(rawFileBudget) ? Math.floor(rawFileBudget) : 8, 1),
    20
  );

  const ranking = rankCandidates(index, query, { includeTests: options.includeTests });
  const sortedFiles = ranking.ranked;

  const matchedFiles: ScoredFileMatch[] = [];
  const omissions: ContextOmission[] = [];
  let omissionsTotal = 0;
  const addOmission = (o: ContextOmission): void => {
    omissionsTotal++;
    if (omissions.length < MAX_OMISSIONS) omissions.push(o);
  };
  const staleFiles: string[] = [];
  const seenContentHashes = new Set<string>();
  let currentTokens = 0;
  const minScoreRatio =
    Number.isFinite(options.minScoreRatio) && (options.minScoreRatio as number) > 0
      ? Math.min(options.minScoreRatio as number, 1)
      : 0;
  const minFiles = Math.max(1, Math.floor(options.minFiles ?? 1));
  const floorRatio =
    minScoreRatio > 0 && ranking.anchor
      ? Math.max(minScoreRatio, ANCHORED_MIN_SCORE_RATIO)
      : minScoreRatio;
  const scoreFloor =
    floorRatio > 0 && sortedFiles.length > 0 ? sortedFiles[0].score * floorRatio : 0;

  for (const item of sortedFiles) {
    const rel = item.file.relativePath;
    const sizeTokens = estimateOmissionTokens(item.file.sizeBytes);

    // Decided before any file is read: a weak match costs no I/O and no tokens.
    if (scoreFloor > 0 && matchedFiles.length >= minFiles && item.score < scoreFloor) {
      addOmission({
        type: "file",
        identifier: rel,
        reason: "low_relevance",
        estimatedTokens: sizeTokens,
      });
      continue;
    }

    if (matchedFiles.length >= fileBudget) {
      addOmission({
        type: "file",
        identifier: rel,
        reason: "budget_exceeded",
        estimatedTokens: sizeTokens,
      });
      continue;
    }

    const snip = readSnippet(index, item, tokenBudget - currentTokens, options.tokenizer);
    switch (snip.status) {
      case "untrusted":
      case "binary":
        addOmission({
          type: "file",
          identifier: rel,
          reason: "untrusted",
          estimatedTokens: sizeTokens,
        });
        continue;
      case "missing":
        staleFiles.push(rel);
        addOmission({
          type: "file",
          identifier: rel,
          reason: "stale",
          estimatedTokens: sizeTokens,
        });
        continue;
      case "too_large":
        addOmission({
          type: "file",
          identifier: rel,
          reason: "budget_exceeded",
          estimatedTokens: estimateOmissionTokens(snip.sizeBytes ?? item.file.sizeBytes),
        });
        continue;
      case "ok":
        break;
      default:
        continue; // not_file / not_indexed: nothing to report
    }

    if (snip.changedSinceIndex) staleFiles.push(rel);

    // Duplicate content elimination: keep only the higher-ranked of identical files.
    const contentHash = snip.contentHash as string;
    if (seenContentHashes.has(contentHash)) continue;
    seenContentHashes.add(contentHash);

    if (snip.overBudget || snip.snippet === undefined) {
      addOmission({
        type: "file",
        identifier: rel,
        reason: "budget_exceeded",
        estimatedTokens: snip.tokens ?? sizeTokens,
      });
      continue;
    }

    matchedFiles.push({
      ...item,
      snippet: snip.snippet,
      startLine: snip.startLine,
      endLine: snip.endLine,
      moreRanges: snip.moreRanges,
      changedSinceIndex: snip.changedSinceIndex,
    });
    currentTokens += snip.tokens ?? 0;
  }

  // A symbol anchor, or (opt-in) a dominant top file that was actually delivered.
  const fileAnchor =
    options.expand?.fileAnchor &&
    !ranking.anchor &&
    ranking.fileAnchor &&
    matchedFiles.some((m) => m.file.relativePath === ranking.fileAnchor?.filePath)
      ? ranking.fileAnchor
      : undefined;
  const expansionAnchor = ranking.anchor ?? fileAnchor;
  if (options.expand && expansionAnchor && matchedFiles.length > 0) {
    currentTokens += expandNeighbors(index, expansionAnchor, options.expand, {
      matchedFiles,
      seenContentHashes,
      staleFiles,
      addOmission,
      tokensLeft: tokenBudget - currentTokens,
      tokenizer: options.tokenizer,
    });
  }

  return {
    matchedFiles,
    matchedSymbols: ranking.matchedSymbols,
    dependencies: ranking.dependencies,
    omissions,
    omissionsTotal,
    candidateCount: sortedFiles.length,
    usedTokens: currentTokens,
    staleFiles,
  };
}
