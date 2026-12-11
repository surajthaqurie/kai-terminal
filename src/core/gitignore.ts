import fs from "fs";
import path from "path";
import ignore, { type Ignore } from "ignore";
import { normalizeCanonicalForIdentity } from "./registry";
import { readVerifiedFile } from "./verifiedRead";

/**
 * `.gitignore` / `.ignore` matching for the indexer's walks (REL2-05).
 *
 * The rules of each file are compiled by `ignore` (node-ignore, the implementation ESLint,
 * Prettier and many others use), which follows the gitignore(5) pattern format: comments,
 * blank lines, `!` negation, `dir/` (directories only), anchored `/x` and `a/b` patterns,
 * `*`, `?`, `[...]` (never across `/`), `**`, `\#` / `\!` / `\ ` escapes and trailing spaces.
 *
 * On top of that this module applies git's rules for WHICH file decides:
 *  - every directory can have its own `.gitignore` (and `.ignore`); its patterns are
 *    relative to that directory;
 *  - for a path, the deepest directory whose rules match it decides (a nested file can
 *    re-include what a parent file excluded, and the other way round); within one
 *    directory the last matching rule wins, and `.ignore` comes after `.gitignore`;
 *  - patterns a caller passes in (`extraPatterns`) take precedence over every file, as
 *    git's command-line excludes do;
 *  - a path inside an excluded directory is excluded, whatever any rule says about the
 *    path itself ("it is not possible to re-include a file if a parent directory of that
 *    file is excluded").
 *
 * Each file is read once per matcher and compiled once per distinct content (a small
 * shared cache keyed by the text, so a changed file is recompiled and an unchanged one is
 * not, across repeated indexing). A line that cannot be compiled is skipped, the way git
 * ignores a pattern it cannot use; it never throws or affects the other lines.
 *
 * Not consulted (documented in KNOWN_LIMITATIONS.md): `.git/info/exclude`, the user's
 * global `core.excludesFile`, and `core.ignorecase` from the repository's config (the
 * platform default is used: case-insensitive on Windows and macOS).
 */

export type EntryKind = "file" | "dir";

/** Ignore files read in every directory, in increasing precedence. */
export const IGNORE_FILE_NAMES = [".gitignore", ".ignore"] as const;

/** Larger ignore files are not read (the indexer's per-file cap). */
export const MAX_IGNORE_FILE_BYTES = 512 * 1024;

/** The decision of one set of rules about one path: the last matching rule's, if any. */
export type RuleVerdict = "ignored" | "unignored" | null;

/** Answers whether a project-relative POSIX path is excluded by ignore rules. */
export interface IgnoreMatcher {
  /** True when `rel` itself, or any directory above it, is ignored. */
  ignoresPath(rel: string, kind: EntryKind): boolean;
}

/** The internal per-path test of node-ignore 7 (no parent-directory recursion). */
interface RuleManagerLike {
  test(
    path: string,
    checkUnignored: boolean,
    mode: string
  ): { ignored: boolean; unignored: boolean };
}

function ruleManagerOf(ig: Ignore): RuleManagerLike | null {
  const rules = (ig as unknown as { _rules?: Partial<RuleManagerLike> })._rules;
  return rules && typeof rules.test === "function" ? (rules as RuleManagerLike) : null;
}

/**
 * Most `*` wildcards one path segment of a pattern may hold. Each is a `[^/]*` in the
 * compiled regular expression, and several in one segment backtrack polynomially against a
 * long name: measured on a 255-character name (the file-system limit), 3 take ~20 ms and 4
 * over a second. Real ignore files rarely use more than two; a pattern over the limit is
 * skipped like a malformed one, so a hostile `.gitignore` cannot stall indexing.
 */
export const MAX_STARS_PER_SEGMENT = 3;

/**
 * node-ignore 7.0.5 cannot express a literal `?`: it turns `?` into "any character" even
 * when escaped (`\?`) or inside `[...]`, producing a pattern that matches nothing. An
 * escaped `\?` is therefore compiled as this private-use character, and every `?` in a
 * tested path is written as it too. The `?` wildcard matches any character, this one
 * included, so nothing else changes. (A real U+E000 in a file name would also match `\?`.)
 */
const LITERAL_QUESTION = "";

/** `line` with every escaped `\?` replaced by `LITERAL_QUESTION` (`\\?` is left alone). */
function encodeLiteralQuestionMarks(line: string): string {
  if (!line.includes("\\?")) return line;
  let out = "";
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === "\\" && i + 1 < line.length) {
      const next = line[i + 1];
      out += next === "?" ? LITERAL_QUESTION : c + next;
      i++;
    } else {
      out += c;
    }
  }
  return out;
}

/** Whether one segment of `line` has more than `MAX_STARS_PER_SEGMENT` runs of `*`. */
function tooComplex(line: string): boolean {
  const body = line.startsWith("!") ? line.slice(1) : line;
  let runs = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\") {
      i++; // an escaped character is a literal
    } else if (c === "/") {
      runs = 0;
    } else if (c === "*") {
      while (body[i + 1] === "*") i++;
      if (++runs > MAX_STARS_PER_SEGMENT) return true;
    }
  }
  return false;
}

/** The rules of one directory (or one caller-supplied list), compiled once. */
export class IgnoreRules {
  private readonly manager: RuleManagerLike | null;

  private constructor(
    private readonly ig: Ignore,
    /** Lines that became rules. */
    readonly ruleCount: number,
    /** Pattern lines that could not be compiled and were skipped. */
    readonly skippedCount: number
  ) {
    this.manager = ruleManagerOf(ig);
  }

  /** Compiles gitignore-format `text` (any line endings). */
  static compile(text: string, ignoreCase: boolean): IgnoreRules {
    return IgnoreRules.fromLines(text.split(/\r?\n/), ignoreCase);
  }

  static fromLines(lines: readonly string[], ignoreCase: boolean): IgnoreRules {
    const ig = ignore({ ignorecase: ignoreCase });
    let ruleCount = 0;
    let skippedCount = 0;
    for (const raw of lines) {
      if (typeof raw !== "string" || raw.trim() === "" || raw.startsWith("#")) continue;
      const line = encodeLiteralQuestionMarks(raw);
      if (tooComplex(line)) {
        skippedCount++;
        continue;
      }
      // Each line is compiled on its own first: a pattern whose regular expression cannot
      // be built (or anything else that throws) is dropped instead of breaking every
      // later match against this directory.
      try {
        const probe = ignore({ ignorecase: ignoreCase }).add(line);
        probe.test("probe");
        probe.test("probe/");
        ig.add(line);
        ruleCount++;
      } catch {
        skippedCount++;
      }
    }
    return new IgnoreRules(ig, ruleCount, skippedCount);
  }

  /**
   * The verdict of these rules about exactly `rel` (relative to the rules' directory),
   * without looking at its parent directories; the caller combines levels and parents.
   */
  test(rel: string, kind: EntryKind): RuleVerdict {
    if (this.ruleCount === 0 || !rel) return null;
    const path = rel.includes("?") ? rel.replace(/\?/g, LITERAL_QUESTION) : rel;
    const subject = kind === "dir" ? `${path}/` : path;
    try {
      const r = this.manager ? this.manager.test(subject, true, "regex") : this.ig.test(subject); // Fallback if node-ignore's internals ever change.
      return r.ignored ? "ignored" : r.unignored ? "unignored" : null;
    } catch {
      return null; // A path node-ignore refuses is matched by no rule.
    }
  }

  /** Whether this build uses the exact per-path test (see the regression test). */
  get exactPerPathTest(): boolean {
    return this.manager !== null;
  }
}

// ---------------------------------------------------------------------------
// Compiled-rules cache (shared by every matcher in the process)
// ---------------------------------------------------------------------------

const CACHE_MAX_ENTRIES = 256;
const CACHE_MAX_CHARS = 8 * 1024 * 1024;
const compiled = new Map<string, IgnoreRules>();
let compiledChars = 0;

/** `text` compiled, reusing an earlier compilation of the same text. */
export function compileIgnoreText(text: string, ignoreCase: boolean): IgnoreRules {
  const key = (ignoreCase ? "i\0" : "c\0") + text;
  const hit = compiled.get(key);
  if (hit) {
    // Most recently used last.
    compiled.delete(key);
    compiled.set(key, hit);
    return hit;
  }
  const rules = IgnoreRules.compile(text, ignoreCase);
  if (key.length <= CACHE_MAX_CHARS) {
    compiled.set(key, rules);
    compiledChars += key.length;
    while (compiled.size > CACHE_MAX_ENTRIES || compiledChars > CACHE_MAX_CHARS) {
      const oldest = compiled.keys().next().value;
      if (oldest === undefined) break;
      compiled.delete(oldest);
      compiledChars -= oldest.length;
    }
  }
  return rules;
}

/** For tests: how many compiled rule sets the shared cache holds. */
export function compiledIgnoreCacheSize(): number {
  return compiled.size;
}

/** git's default `core.ignorecase`: on for the case-insensitive file systems of Windows and macOS. */
export function defaultIgnoreCase(platform: string = process.platform): boolean {
  return platform === "win32" || platform === "darwin";
}

// ---------------------------------------------------------------------------
// Matchers
// ---------------------------------------------------------------------------

const MAX_MEMO_DIRS = 200_000;

function parentDir(rel: string): string {
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

function splitRel(rel: string): string[] {
  return rel
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s !== "" && s !== ".");
}

/**
 * Combines rule levels the way git does, with the per-directory decisions memoized (a
 * walk asks about each directory's children, so every ancestor is decided once).
 */
abstract class LevelMatcher implements IgnoreMatcher {
  private readonly dirDecisions = new Map<string, boolean>();

  constructor(private readonly extra: IgnoreRules | null) {}

  /** The rules that live in directory `dirRel` ("" is the root), or null. */
  protected abstract rulesFor(dirRel: string): IgnoreRules | null;

  /** The decision about `rel` itself, its parents assumed not ignored. */
  private decideEntry(rel: string, kind: EntryKind): boolean {
    const forced = this.extra?.test(rel, kind) ?? null;
    if (forced) return forced === "ignored";
    for (let dir = parentDir(rel); ; dir = parentDir(dir)) {
      const rules = this.rulesFor(dir);
      if (rules) {
        const verdict = rules.test(dir ? rel.slice(dir.length + 1) : rel, kind);
        if (verdict) return verdict === "ignored";
      }
      if (dir === "") return false;
    }
  }

  ignoresPath(rel: string, kind: EntryKind): boolean {
    const segments = splitRel(rel);
    let prefix = "";
    for (let i = 0; i < segments.length; i++) {
      prefix = prefix ? `${prefix}/${segments[i]}` : segments[i];
      const last = i === segments.length - 1;
      if (!last || kind === "dir") {
        let ignored = this.dirDecisions.get(prefix);
        if (ignored === undefined) {
          ignored = this.decideEntry(prefix, "dir");
          // Bounded: a walk is capped well below this; a long-lived list matcher starts over.
          if (this.dirDecisions.size >= MAX_MEMO_DIRS) this.dirDecisions.clear();
          this.dirDecisions.set(prefix, ignored);
        }
        if (ignored) return true;
      } else if (this.decideEntry(prefix, kind)) {
        return true;
      }
    }
    return false;
  }
}

/** A fixed list of root-relative patterns (no files are read). */
export class PatternListMatcher extends LevelMatcher {
  constructor(patterns: readonly string[], ignoreCase: boolean) {
    super(null);
    this.root = IgnoreRules.fromLines(patterns, ignoreCase);
  }
  private readonly root: IgnoreRules;
  protected rulesFor(dirRel: string): IgnoreRules | null {
    return dirRel === "" ? this.root : null;
  }
}

export interface ProjectMatcherOptions {
  /** Root-relative patterns that override every ignore file (the caller's excludes). */
  extraPatterns?: readonly string[];
  platform?: string;
  /** Defaults to git's platform default (`defaultIgnoreCase`). */
  ignoreCase?: boolean;
  /** Reads `name` in project directory `dirRel`; defaults to a bounded, root-confined read. */
  readIgnoreFile?: (dirRel: string, name: string) => string | null;
}

/**
 * The ignore files of a project, read lazily (each directory's at most once) as the walk
 * reaches it. Create one per walk: a later walk reads the files again, so edits are seen.
 */
export class ProjectIgnoreMatcher extends LevelMatcher {
  private readonly levels = new Map<string, IgnoreRules | null>();
  private readonly ignoreCase: boolean;
  private readonly read: (dirRel: string, name: string) => string | null;

  constructor(
    private readonly canonicalRoot: string,
    opts: ProjectMatcherOptions = {}
  ) {
    const ignoreCase = opts.ignoreCase ?? defaultIgnoreCase(opts.platform);
    const extra =
      opts.extraPatterns && opts.extraPatterns.length > 0
        ? IgnoreRules.fromLines(opts.extraPatterns, ignoreCase)
        : null;
    super(extra);
    this.ignoreCase = ignoreCase;
    this.read =
      opts.readIgnoreFile ??
      ((dirRel, name) => readIgnoreFileWithinRoot(this.canonicalRoot, dirRel, name));
  }

  protected rulesFor(dirRel: string): IgnoreRules | null {
    if (this.levels.has(dirRel)) return this.levels.get(dirRel) ?? null;
    const texts: string[] = [];
    for (const name of IGNORE_FILE_NAMES) {
      const text = this.read(dirRel, name);
      if (text) texts.push(text);
    }
    const rules = texts.length > 0 ? compileIgnoreText(texts.join("\n"), this.ignoreCase) : null;
    const usable = rules && rules.ruleCount > 0 ? rules : null;
    this.levels.set(dirRel, usable);
    return usable;
  }

  /** For tests and diagnostics: how many directories' ignore files were looked up. */
  get directoriesRead(): number {
    return this.levels.size;
  }
}

/**
 * Reads ignore file `name` in project directory `dirRel`: only a regular file whose real
 * location is inside the project (a link leading out is not followed), at most
 * `MAX_IGNORE_FILE_BYTES`. Null when absent or refused.
 */
export function readIgnoreFileWithinRoot(
  canonicalRoot: string,
  dirRel: string,
  name: string
): string | null {
  const full = path.join(canonicalRoot, ...splitRel(dirRel), name);
  let real: string;
  try {
    real = fs.realpathSync(full);
  } catch {
    return null;
  }
  const root = normalizeCanonicalForIdentity(canonicalRoot);
  const target = normalizeCanonicalForIdentity(real);
  if (target !== root && !target.startsWith(root.endsWith("/") ? root : `${root}/`)) return null;
  try {
    // Opened and checked like any project file, and never read past the cap (S5).
    const read = readVerifiedFile(real, MAX_IGNORE_FILE_BYTES, { root: canonicalRoot });
    return read.ok ? read.buf.toString("utf-8") : null;
  } catch {
    return null;
  }
}

const listMatchers = new Map<string, PatternListMatcher>();

/** A matcher for a fixed pattern list, reused for the same list (bounded). */
export function matcherForPatterns(
  patterns: readonly string[],
  ignoreCase: boolean = defaultIgnoreCase()
): IgnoreMatcher {
  const key = (ignoreCase ? "i\0" : "c\0") + patterns.join("\n");
  let m = listMatchers.get(key);
  if (!m) {
    if (listMatchers.size >= 64) listMatchers.clear();
    m = new PatternListMatcher(patterns, ignoreCase);
    listMatchers.set(key, m);
  }
  return m;
}
