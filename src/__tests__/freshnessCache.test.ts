import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  detectStaleIndexEntries,
  detectStaleIndexEntriesAsync,
  indexProject,
  invalidateFreshnessMemo,
  lastImportResolutionStats,
} from "../core/indexer";
import {
  ensureFreshIndex,
  getGraphFreshness,
  getGraphFreshnessAsync,
  isUpToDate,
} from "../core/codeModeWorkflow";
import { ProjectLock, registerProject } from "../core/registry";
import type { ProjectIndex } from "../core/types";
import { callTool } from "./helpers/mcpCall";

/**
 * P1 / P4 / P6: the freshness gate is cheap on a warm call without hiding any change, an
 * incomplete scan is never reported `fresh`, `kai_refresh_index` goes through the shared
 * refresh, and an incremental build resolves only the imports a change can affect (with
 * the same answers as a full resolution). No wall-clock assertions: the timing ceilings
 * are in freshnessGateScale.test.ts (perf tier).
 */

let kaiHome = "";
let root = "";
let savedHome: string | undefined;
const HOUR_AGO = new Date(Date.now() - 3_600_000);

function write(rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** Make every file and folder look an hour old, so listings and hashes count as settled. */
function age(dir: string = root): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) age(full);
    fs.utimesSync(full, HOUR_AGO, HOUR_AGO);
  }
  fs.utimesSync(dir, HOUR_AGO, HOUR_AGO);
}

beforeEach(() => {
  savedHome = process.env.KAI_HOME;
  kaiHome = fs.mkdtempSync(path.join(os.tmpdir(), "kai-freshcache-home-"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kai-freshcache-proj-"));
  process.env.KAI_HOME = kaiHome;
  write("src/a.ts", "export function alpha() { return 1; }\n");
  write("src/lib/b.ts", 'import { alpha } from "../a";\nexport const beta = alpha();\n');
  write("docs/readme.md", "# readme\n");
  invalidateFreshnessMemo();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  invalidateFreshnessMemo();
  if (savedHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedHome;
  fs.rmSync(kaiHome, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

/**
 * An index of an hour-old tree, checked "a minute later": `utimes` itself moves a
 * folder's ctime to now, so the clock is moved on instead of waiting for the folders'
 * timestamps to settle.
 */
async function settledIndex(): Promise<ProjectIndex> {
  age();
  const index = await indexProject(registerProject(root));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60_000);
  return index;
}

describe("the warm freshness check reuses only what cannot hide a change (P1)", () => {
  it("lists no unchanged, settled folder a second time", async () => {
    const index = await settledIndex();
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
    const readdir = vi.spyOn(fs, "readdirSync");
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
    expect(readdir).not.toHaveBeenCalled();
  });

  it("still sees an edit to a tracked file on the very next check", async () => {
    const index = await settledIndex();
    detectStaleIndexEntries(index);
    write("src/lib/b.ts", 'import { alpha } from "../a";\nexport const beta = alpha() + 1;\n');
    expect(detectStaleIndexEntries(index).staleFiles).toEqual(["src/lib/b.ts"]);
    expect((await detectStaleIndexEntriesAsync(index)).staleFiles).toEqual(["src/lib/b.ts"]);
  });

  it("finds a new file in one folder while every other folder is reused", async () => {
    const index = await settledIndex();
    detectStaleIndexEntries(index);
    write("src/lib/new.ts", "export const fresh = 1;\n");
    const drift = await detectStaleIndexEntriesAsync(index);
    expect(drift.newFiles).toEqual(["src/lib/new.ts"]);
    expect(drift.isStale).toBe(true);
  });

  it("sees deletions and new folders", async () => {
    const index = await settledIndex();
    detectStaleIndexEntries(index);
    fs.rmSync(path.join(root, "docs/readme.md"));
    write("src/deep/er/c.ts", "export const c = 1;\n");
    const drift = detectStaleIndexEntries(index);
    expect(drift.deletedFiles).toEqual(["docs/readme.md"]);
    expect(drift.newFiles).toEqual(["src/deep/er/c.ts"]);
  });

  it("drops every remembered verdict when an ignore file is edited in place", async () => {
    write(".gitignore", "gen/\n");
    write("gen/out.ts", "export const generated = 1;\n");
    const index = await settledIndex();
    expect(Object.keys(index.files)).not.toContain("gen/out.ts");
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
    // Rewritten in place: the folder's timestamps do not move, only the ignore file's
    // own stat says anything changed.
    fs.writeFileSync(path.join(root, ".gitignore"), "# nothing ignored\n");
    expect(detectStaleIndexEntries(index).newFiles).toContain("gen/out.ts");
  });

  it("does not trust a listing taken in the same timestamp tick as a change", async () => {
    const index = await indexProject(registerProject(root)); // folders just written
    detectStaleIndexEntries(index);
    const readdir = vi.spyOn(fs, "readdirSync");
    detectStaleIndexEntries(index);
    // Folders changed within the racy window are listed again, not reused.
    expect(readdir.mock.calls.length).toBeGreaterThan(0);
  });

  it("a write signal makes the next check list the touched folder again", async () => {
    const index = await settledIndex();
    detectStaleIndexEntries(index);
    invalidateFreshnessMemo(index.meta.canonicalPath, "src/lib/b.ts");
    const readdir = vi.spyOn(fs, "readdirSync");
    detectStaleIndexEntries(index);
    const listed = readdir.mock.calls.map((c) => path.basename(String(c[0])));
    expect(listed).toEqual(["lib"]);
  });

  it("hashes a racily clean file once its timestamps settled, then trusts its stat", async () => {
    const meta = registerProject(root);
    const index = await indexProject(meta); // every file is racily clean: written just now
    const open = vi.spyOn(fs, "openSync");
    detectStaleIndexEntries(index);
    const firstHashes = open.mock.calls.length;
    expect(firstHashes).toBeGreaterThan(0);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    open.mockClear();
    expect(detectStaleIndexEntries(index).isStale).toBe(false); // verified, now remembered
    expect(open.mock.calls.length).toBe(firstHashes);
    open.mockClear();
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
    expect(open).not.toHaveBeenCalled();
    vi.useRealTimers();

    // A same-size edit with the old mtime put back still shows (ctime moved).
    const file = path.join(root, "src/a.ts");
    const before = fs.statSync(file);
    fs.writeFileSync(file, "export function alpha() { return 2; }\n");
    fs.utimesSync(file, before.atime, before.mtime);
    await new Promise((r) => setTimeout(r, 20));
    expect(detectStaleIndexEntries(index).staleFiles).toContain("src/a.ts");
  });

  it("the async and synchronous checks agree", async () => {
    const index = await settledIndex();
    write("src/x.ts", "export const x = 1;\n");
    write("src/a.ts", "export function alpha() { return 'changed'; }\n");
    fs.rmSync(path.join(root, "docs/readme.md"));
    const sync = detectStaleIndexEntries(index);
    invalidateFreshnessMemo();
    const async_ = await detectStaleIndexEntriesAsync(index);
    expect(async_).toEqual(sync);
  });
});

describe("an incomplete scan is never reported fresh (P6)", () => {
  it("reports `partial`, does not loop on refreshes, and says so on every read", async () => {
    for (let i = 0; i < 10; i++) write(`src/many/f${i}.ts`, `export const f${i} = ${i};\n`);
    const meta = registerProject(root);
    const capped = await indexProject(meta, { maxTotalFiles: 5 });
    expect(capped.scan?.fileLimitReached).toBe(true);
    expect(getGraphFreshness(capped)).toBe("partial");
    expect(await getGraphFreshnessAsync(capped)).toBe("partial");
    expect(isUpToDate("partial")).toBe(true);

    const gate = await ensureFreshIndex(meta, capped);
    expect(gate.refreshOutcome).toBe("not-required");
    expect(gate.freshnessAfter).toBe("partial");

    const complete = await indexProject(meta);
    expect(getGraphFreshness(complete)).toBe("fresh");
  });
});

describe("kai_refresh_index uses the shared refresh (P4)", () => {
  it("waits for another session's build without blocking the event loop", async () => {
    const meta = registerProject(root);
    await indexProject(meta);
    const other = new ProjectLock(meta.id);
    expect(other.acquire(1000)).toBe(true);
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 20);
    setTimeout(() => other.release(), 300);
    try {
      const r = await callTool(root, "kai_refresh_index", {});
      expect(r.error).toBeUndefined();
      expect(r.json?.refreshed).toBe(true);
      // The synchronous lock wait of a direct indexProject call froze timers for 6 s.
      expect(ticks).toBeGreaterThan(5);
    } finally {
      clearInterval(ticker);
      other.release();
    }
  });

  it("two refreshes at once share one build", async () => {
    await indexProject(registerProject(root));
    write("src/c.ts", "export const c = 1;\n");
    const [a, b] = await Promise.all([
      callTool(root, "kai_refresh_index", {}),
      callTool(root, "kai_refresh_index", {}),
    ]);
    expect(a.json?.timestamp).toBeDefined();
    expect(b.json?.timestamp).toBe(a.json?.timestamp);
  });

  it("a forced rebuild still rebuilds", async () => {
    const meta = registerProject(root);
    const first = await indexProject(meta);
    const r = await callTool(root, "kai_refresh_index", { forceRebuild: true });
    expect(r.json?.timestamp).not.toBe(first.generatedAt);
  });
});

/** Resolution fields of every dependency, by file. */
function resolutions(index: ProjectIndex): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  for (const [rel, file] of Object.entries(index.files).sort(([x], [y]) => x.localeCompare(y))) {
    out[rel] = file.dependencies.map((d) => ({
      spec: d.targetSpecifier,
      resolvedPath: d.resolvedPath,
      resolvedPaths: d.resolvedPaths,
      resolution: d.resolution,
      isExternal: d.isExternal,
    }));
  }
  return out;
}

describe("incremental builds resolve only the imports a change can affect (P4)", () => {
  it("re-resolves the edited file only, with the same answers as a full resolution", async () => {
    write("src/barrel/index.ts", 'export * from "./one";\nexport { two } from "./two";\n');
    write("src/barrel/one.ts", "export const one = 1;\n");
    write("src/barrel/two.ts", "export const two = 2;\n");
    write("src/use.ts", 'import { one, two } from "./barrel";\nimport { gone } from "./later";\n');
    write("src/side.ts", 'import "./barrel";\n');
    write("py/pkg/__init__.py", "");
    write("py/pkg/mod.py", "from .helper import util\n");
    write("py/pkg/helper.py", "def util():\n    return 1\n");
    for (let i = 0; i < 20; i++) write(`src/other/o${i}.ts`, `export const o${i} = ${i};\n`);
    const meta = registerProject(root);
    await indexProject(meta);

    const check = async (expectIncremental: boolean): Promise<void> => {
      const incremental = await indexProject(meta);
      const stats = lastImportResolutionStats();
      if (expectIncremental) expect(stats.mode, stats.reason).toBe("incremental");
      const full = await indexProject(meta, { forceRebuild: true, dryRun: true });
      expect(resolutions(incremental)).toEqual(resolutions(full));
      // Bring the process's record back to the published snapshot for the next step.
      await indexProject(meta);
    };

    // One file edited: only it is resolved again.
    write("src/barrel/one.ts", "export const one = 1;\nexport const uno = 1;\n");
    await check(true);
    write("src/barrel/one.ts", "export const one = 11;\n");
    await indexProject(meta);
    expect(lastImportResolutionStats()).toMatchObject({ mode: "incremental", filesResolved: 1 });

    // A file that an unresolved import names appears.
    write("src/later.ts", "export const gone = 1;\n");
    await check(true);
    // A barrel's re-export target goes away.
    fs.rmSync(path.join(root, "src/barrel/two.ts"));
    await check(true);
    // A file shadows a folder index (`./barrel.ts` beats `./barrel/index.ts`).
    write("src/barrel.ts", "export const one = 'shadow';\n");
    await check(true);
    // A Python module the package imports is replaced.
    fs.rmSync(path.join(root, "py/pkg/helper.py"));
    write("py/pkg/helper/__init__.py", "def util():\n    return 2\n");
    await check(false); // __init__.py changes the package layout: a full resolution
  });

  it("resolves everything after a resolver config changes", async () => {
    write("tsconfig.json", '{ "compilerOptions": { "baseUrl": "." } }\n');
    const meta = registerProject(root);
    await indexProject(meta);
    write(
      "tsconfig.json",
      '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }\n'
    );
    await indexProject(meta);
    expect(lastImportResolutionStats().mode).toBe("full");
  });
});
