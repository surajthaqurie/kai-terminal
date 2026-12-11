import fs from "fs";
import path from "path";
import { DEFAULT_EXCLUDED_DIRS, invalidateFreshnessMemo, toPosixRel } from "./indexer";
import { ensureFreshIndex } from "./codeModeWorkflow";
import { loadProjectIndexShared, registerProject, resolveCanonicalPath } from "./registry";
import { IGNORE_FILE_NAMES, ProjectIgnoreMatcher } from "./gitignore";
import { evaluateWalkEntry } from "./securityPolicy";

/**
 * Opt-in graph freshness watcher for pure-MCP clients (`kai mcp --watch` or
 * `KAI_MCP_WATCH=1`).
 *
 * A pure-MCP client that edits files without ever calling a graph-dependent
 * read or `kai_sync_graph` leaves the graph stale by design. This watcher
 * closes that gap on demand: filesystem events mark the project dirty, and a
 * trailing-edge debounce runs exactly one `ensureFreshIndex` pass (the same
 * bounded, lock-guarded, identity-checked refresh the read tools use).
 * Refreshes never overlap; a change that lands mid-refresh schedules one
 * follow-up pass.
 *
 * Events in folders the index never reads do not count: excluded and hidden folders
 * (`node_modules`, `.git`, `dist`, ...) and folders the project's `.gitignore` /
 * `.ignore` exclude (`test-results/`, ...). On Linux, where Node implements a
 * recursive watch by adding one inotify watch per directory, the watcher instead
 * watches each directory the index can reach, one by one, and never those folders
 * (a recursive watch of the root also watched every folder of `node_modules` and `.git`
 * and could exhaust the inotify limit). On Windows and macOS the native recursive watch
 * is used and the same filter is applied to its events.
 *
 * Off by default: no background activity unless explicitly requested. It is
 * best effort and never throws — if the platform cannot watch the tree (for
 * example the Linux inotify watch limit) it reports once on stderr and the
 * read-tool gate keeps working exactly as before.
 */

const DEFAULT_WATCH_DEBOUNCE_MS = 1500;
/** Directories watched one by one at most (Linux); past it the read tools' gate covers the rest. */
export const MAX_WATCHED_DIRECTORIES = 4096;
const MAX_WATCH_DEPTH = 20;

export interface GraphWatcherOptions {
  debounceMs?: number;
  /** Called after each completed refresh pass (also used by tests). */
  onRefresh?: (outcome: string) => void;
  log?: (message: string) => void;
  /** The platform whose watching strategy to use (tests); defaults to `process.platform`. */
  platform?: string;
}

export interface GraphWatcher {
  close(): void;
}

/** True when a changed path (relative to the project root) can affect the graph. */
export function isWatchRelevantPath(relPath: string): boolean {
  if (!relPath) return true; // unknown path: be conservative, let the refresh decide
  const parts = relPath.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return true;
  return !parts.some(
    (p, i) => DEFAULT_EXCLUDED_DIRS.has(p) || (i < parts.length - 1 && p.startsWith("."))
  );
}

/**
 * True when a change at `relPath` can affect the graph: not inside an excluded or hidden
 * folder, and not inside a folder (or at a file) the project's ignore files exclude. The
 * kind of a changed entry is not known from the event, so a path is skipped when it is
 * ignored either as a file or as a folder. Skipping only ever loses a watcher trigger:
 * the read tools' own gate still sees every change.
 */
export function isWatchRelevantChange(relPath: string, ignore: ProjectIgnoreMatcher): boolean {
  if (!isWatchRelevantPath(relPath)) return false;
  const rel = toPosixRel(relPath).replace(/^\/+|\/+$/g, "");
  if (!rel) return true;
  try {
    return !ignore.ignoresPath(rel, "file") && !ignore.ignoresPath(rel, "dir");
  } catch {
    return true;
  }
}

/** A change to an ignore file changes which folders count. */
function isIgnoreFile(relPath: string): boolean {
  const base = toPosixRel(relPath).split("/").pop()?.toLowerCase() ?? "";
  return (IGNORE_FILE_NAMES as readonly string[]).includes(base);
}

/**
 * The folders the index can reach, root first ("" is the root), judged by the same
 * policy as the indexer's walk: no excluded, hidden, credential or ignored folder. Links
 * are not followed (a folder inside the project that a link leads to is watched under
 * its own path). At most `maxDirs`; `truncated` says the tree had more.
 */
export function listWatchDirectories(
  canonicalRoot: string,
  opts: { maxDirs?: number; ignore?: ProjectIgnoreMatcher; platform?: string } = {}
): { dirs: string[]; truncated: boolean } {
  const maxDirs = opts.maxDirs ?? MAX_WATCHED_DIRECTORIES;
  const ignore = opts.ignore ?? new ProjectIgnoreMatcher(canonicalRoot);
  const dirs: string[] = [];
  let truncated = false;
  const queue: Array<{ rel: string; depth: number }> = [{ rel: "", depth: 0 }];
  while (queue.length > 0) {
    const { rel, depth } = queue.shift() as { rel: string; depth: number };
    if (dirs.length >= maxDirs) {
      truncated = true;
      break;
    }
    dirs.push(rel);
    if (depth >= MAX_WATCH_DEPTH) continue;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(rel ? path.join(canonicalRoot, rel) : canonicalRoot, {
        withFileTypes: true,
      });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const verdict = evaluateWalkEntry({
        canonicalRoot,
        relPath: childRel,
        name: entry.name,
        isSymlink: false,
        canonical: path.join(canonicalRoot, childRel),
        kind: "dir",
        ignore,
        platform: opts.platform,
      });
      if (verdict.allowed) queue.push({ rel: childRel, depth: depth + 1 });
    }
  }
  return { dirs, truncated };
}

export function startGraphWatcher(
  projectRoot: string,
  options: GraphWatcherOptions = {}
): GraphWatcher {
  const debounceMs = options.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
  const platform = options.platform ?? process.platform;
  const log = options.log ?? ((m: string) => process.stderr.write(`[kai-mcp] ${m}\n`));
  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let dirtyDuringRun = false;
  let closed = false;
  let canonicalRoot = projectRoot;
  try {
    canonicalRoot = resolveCanonicalPath(projectRoot);
  } catch {
    // Watch the path as given; the refresh resolves it again.
  }
  let ignore = new ProjectIgnoreMatcher(canonicalRoot);

  const refresh = async (): Promise<void> => {
    if (closed) return;
    if (running) {
      dirtyDuringRun = true;
      return;
    }
    running = true;
    let outcome = "refresh-failed";
    try {
      const meta = registerProject(projectRoot);
      // The shared read-only parse: unchanged index.json is not parsed again per pass.
      const ensured = await ensureFreshIndex(meta, loadProjectIndexShared(meta.id).index);
      outcome = ensured.refreshOutcome;
    } catch {
      // Best effort: the read-tool gate still reconciles on the next call.
    } finally {
      running = false;
    }
    options.onRefresh?.(outcome);
    if (dirtyDuringRun && !closed) {
      dirtyDuringRun = false;
      schedule();
    }
  };

  const schedule = (): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, debounceMs);
    timer.unref?.();
  };

  /** One change event, its path relative to the project root ("" when unknown). */
  const onChange = (rel: string): void => {
    if (closed) return;
    if (rel && isIgnoreFile(rel)) {
      // Which folders count may have changed: judge later events by the new rules.
      ignore = new ProjectIgnoreMatcher(canonicalRoot);
      if (perDirectory) syncDirectoryWatchers();
    } else if (rel && !isWatchRelevantChange(rel, ignore)) {
      return;
    }
    // A write signal: the next freshness check looks at this part of the tree afresh.
    invalidateFreshnessMemo(canonicalRoot, rel || undefined);
    schedule();
  };

  // --- Linux: one watch per reachable directory -----------------------------------
  const perDirectory = platform === "linux";
  const dirWatchers = new Map<string, fs.FSWatcher>();
  let warnedTruncated = false;

  const unwatchDir = (rel: string): void => {
    const w = dirWatchers.get(rel);
    if (!w) return;
    dirWatchers.delete(rel);
    try {
      w.close();
    } catch {
      // Already gone.
    }
  };

  const watchDir = (rel: string): boolean => {
    if (closed || dirWatchers.has(rel)) return true;
    try {
      const full = rel ? path.join(canonicalRoot, rel) : canonicalRoot;
      const w = fs.watch(full, { persistent: false }, (_event, filename) => {
        const name = filename ? String(filename) : "";
        const changed = name ? (rel ? `${rel}/${toPosixRel(name)}` : toPosixRel(name)) : rel;
        // A folder created here is watched too (and anything already inside it).
        if (name && !dirWatchers.has(changed)) {
          try {
            if (fs.statSync(path.join(canonicalRoot, changed)).isDirectory()) {
              syncDirectoryWatchers();
            }
          } catch {
            unwatchDir(changed); // removed or renamed away
          }
        }
        onChange(changed);
      });
      w.on("error", () => {
        if (rel === "") {
          log(
            "graph watcher stopped (the project folder is gone); graph freshness falls back to read-time gating."
          );
          closeAll();
        } else {
          unwatchDir(rel); // the folder was removed
          onChange(rel);
        }
      });
      dirWatchers.set(rel, w);
      return true;
    } catch (err) {
      if (rel === "") throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOSPC" || code === "EMFILE") {
        log(
          `graph watcher: the system watch limit is reached (${code}); folders not watched are covered by read-time gating.`
        );
        return false;
      }
      return true; // vanished meanwhile
    }
  };

  /** Watch exactly the directories the index can reach now. */
  function syncDirectoryWatchers(): void {
    if (closed) return;
    const { dirs, truncated } = listWatchDirectories(canonicalRoot, { ignore, platform });
    if (truncated && !warnedTruncated) {
      warnedTruncated = true;
      log(
        `graph watcher: watching the first ${MAX_WATCHED_DIRECTORIES} folders only; changes elsewhere are picked up by read-time gating.`
      );
    }
    const wanted = new Set(dirs);
    for (const rel of [...dirWatchers.keys()]) if (!wanted.has(rel)) unwatchDir(rel);
    for (const rel of dirs) if (!watchDir(rel)) break;
  }

  // --- Windows / macOS: one native recursive watch ---------------------------------
  let recursiveWatcher: fs.FSWatcher | null = null;

  function closeAll(): void {
    recursiveWatcher?.close();
    recursiveWatcher = null;
    for (const rel of [...dirWatchers.keys()]) unwatchDir(rel);
  }

  try {
    if (perDirectory) {
      syncDirectoryWatchers();
    } else {
      recursiveWatcher = fs.watch(
        canonicalRoot,
        { recursive: true, persistent: false },
        (_event, filename) => onChange(filename ? toPosixRel(path.normalize(String(filename))) : "")
      );
      recursiveWatcher.on("error", (err) => {
        log(
          `graph watcher stopped (${err.message}); graph freshness falls back to read-time gating.`
        );
        recursiveWatcher?.close();
        recursiveWatcher = null;
      });
    }
  } catch (err) {
    closeAll();
    log(
      `graph watcher unavailable (${err instanceof Error ? err.message : String(err)}); graph freshness falls back to read-time gating.`
    );
  }

  return {
    close(): void {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      closeAll();
    },
  };
}
