import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { indexProject } from "../core/indexer";
import {
  INDEX_FORMAT_VERSION,
  IndexTooLargeError,
  buildSymbolIndex,
  checkPersistenceConsistency,
  getProjectIndexPath,
  getProjectStorageDir,
  invalidateIndexCache,
  loadProjectIndex,
  loadProjectIndexShared,
  markProjectGraphStatus,
  registerProject,
  saveProjectIndex,
} from "../core/registry";
import type { IndexedFile, IndexedSymbol, ProjectIndex, ProjectMeta } from "../core/types";
import { callTool } from "./helpers/mcpCall";
import { perfTest, recordPerf } from "./helpers/testTiers";

/**
 * `index.json` format 2 (P2) and the size ceiling (P3): compact JSON without the derived
 * `symbolIndex`, older files still readable, one parse per change of the file, and an
 * index too large to save fails with a clear error instead of crashing.
 */

let root = "";

function write(rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

function readRaw(id: string): string {
  return fs.readFileSync(getProjectIndexPath(id), "utf-8");
}

async function buildSmall() {
  write(
    "src/a.ts",
    'import { beta } from "./b";\nexport function alpha(): number {\n  return beta();\n}\n'
  );
  write("src/b.ts", "export function beta(): number {\n  return 2;\n}\nexport class Gamma {}\n");
  write("src/c.ts", "export function alpha(x: number): number {\n  return x;\n}\n");
  const meta = registerProject(root);
  const built = await indexProject(meta);
  return { meta, built };
}

/** An index of `n` files with `perFile` symbols each, signatures padded by `pad` characters. */
function syntheticIndex(meta: ProjectMeta, n: number, perFile: number, pad: number): ProjectIndex {
  const files: Record<string, IndexedFile> = {};
  const padding = "p".repeat(pad);
  for (let i = 0; i < n; i++) {
    const rel = `src/f${i}.ts`;
    const symbols: IndexedSymbol[] = [];
    for (let k = 0; k < perFile; k++) {
      symbols.push({
        name: `s${i}_${k}`,
        kind: "function",
        filePath: rel,
        location: { filePath: rel, line: k + 1, column: 0, endLine: k + 1 },
        signature: `export function s${i}_${k}(x: "${padding}"): void`,
        isExported: true,
      });
    }
    files[rel] = {
      relativePath: rel,
      canonicalPath: path.join(root, rel),
      sizeBytes: 100,
      mtimeMs: 1,
      sha256: "0".repeat(64),
      language: "typescript",
      symbols,
      dependencies: [],
      isTest: false,
      isConfig: false,
      isDoc: false,
    };
  }
  return {
    meta: { ...meta, status: "ready" },
    files,
    symbolIndex: buildSymbolIndex(files),
    rules: [],
    totalTokensEstimated: 0,
    generatedAt: new Date().toISOString(),
  };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kai-index-format-"));
  invalidateIndexCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  invalidateIndexCache();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("index.json format 2", () => {
  it("is written compact, versioned, and without the derived symbolIndex", async () => {
    const { meta } = await buildSmall();
    const raw = readRaw(meta.id);
    expect(raw.startsWith(`{"indexFormat":${INDEX_FORMAT_VERSION},`)).toBe(true);
    expect(raw).not.toContain("\n");
    const onDisk = JSON.parse(raw) as Record<string, unknown>;
    expect(onDisk).not.toHaveProperty("symbolIndex");
    expect(Object.keys(onDisk.files as object).sort()).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
  });

  it("loads with a symbolIndex equal to the one the indexer built, sharing the symbol objects", async () => {
    const { meta, built } = await buildSmall();
    const loaded = loadProjectIndex(meta.id);
    expect(loaded).not.toBeNull();
    expect(JSON.parse(JSON.stringify(loaded!.symbolIndex))).toEqual(
      JSON.parse(JSON.stringify(built.symbolIndex))
    );
    expect(Object.keys(loaded!.symbolIndex)).toEqual(Object.keys(built.symbolIndex));
    expect(loaded!.symbolIndex.alpha.map((s) => s.filePath)).toEqual(["src/a.ts", "src/c.ts"]);
    // One object per symbol, referenced from both places (no second copy in memory).
    expect(loaded!.symbolIndex.beta[0]).toBe(loaded!.files["src/b.ts"].symbols[0]);
    // Prototype-safe like the indexer's own map.
    expect(Object.getPrototypeOf(loaded!.symbolIndex)).toBeNull();
    expect(buildSymbolIndex({ x: { symbols: "not an array" } })).toEqual({});
  });

  it("round-trips through the MCP tools and a refresh", async () => {
    const { meta } = await buildSmall();
    const found = await callTool(root, "kai_find_symbol", { name: "Gamma" });
    expect(found.error, found.text).toBeUndefined();
    expect(found.json!.foundCount).toBe(1);
    write("src/d.ts", "export function delta(): number {\n  return 4;\n}\n");
    const after = await indexProject(meta);
    expect(after.symbolIndex.delta).toHaveLength(1);
    expect(loadProjectIndex(meta.id)!.symbolIndex.delta[0].filePath).toBe("src/d.ts");
    expect(checkPersistenceConsistency(meta.id)).toEqual({ consistent: true });
  });

  it("a status mark rewrites the file compact and still loadable", async () => {
    const { meta } = await buildSmall();
    expect(markProjectGraphStatus(meta.id, "stale")).toBe(true);
    const raw = readRaw(meta.id);
    expect(raw).not.toContain("\n");
    expect(JSON.parse(raw)).not.toHaveProperty("symbolIndex");
    const loaded = loadProjectIndex(meta.id);
    expect(loaded?.meta.status).toBe("stale");
    expect(Object.keys(loaded!.symbolIndex)).toContain("beta");
  });
});

describe("older index files keep working", () => {
  it("reads a pretty-printed index with a stored symbolIndex and no format version", async () => {
    const { meta, built } = await buildSmall();
    // Exactly what the previous build wrote: the whole object, symbolIndex included, indented.
    const legacy = JSON.parse(JSON.stringify(built)) as Record<string, unknown>;
    delete legacy.indexFormat;
    // A stored symbolIndex is used as written (here it no longer lists Gamma).
    const stored = legacy.symbolIndex as Record<string, unknown>;
    delete stored.Gamma;
    fs.writeFileSync(getProjectIndexPath(meta.id), JSON.stringify(legacy, null, 2));

    const loaded = loadProjectIndex(meta.id);
    expect(loaded).not.toBeNull();
    expect(Object.keys(loaded!.symbolIndex)).not.toContain("Gamma");
    expect(loaded!.symbolIndex.beta[0].name).toBe("beta");
    expect(loadProjectIndexShared(meta.id).index?.files["src/a.ts"].relativePath).toBe("src/a.ts");
    expect(checkPersistenceConsistency(meta.id)).toEqual({ consistent: true });
    const found = await callTool(root, "kai_find_symbol", { name: "beta" });
    expect(found.json!.foundCount).toBe(1);

    // The next build writes format 2 (and the stored map is rebuilt from the files).
    const rebuilt = await indexProject(meta, { forceRebuild: true });
    expect(rebuilt.symbolIndex.Gamma).toHaveLength(1);
    expect(readRaw(meta.id).startsWith(`{"indexFormat":${INDEX_FORMAT_VERSION},`)).toBe(true);
  });

  it("refuses an old-layout file without symbolIndex and a file from a newer format", async () => {
    const { meta, built } = await buildSmall();
    const damaged = JSON.parse(JSON.stringify(built)) as Record<string, unknown>;
    delete damaged.symbolIndex;
    delete damaged.indexFormat;
    fs.writeFileSync(getProjectIndexPath(meta.id), JSON.stringify(damaged));
    expect(loadProjectIndex(meta.id)).toBeNull();
    expect(checkPersistenceConsistency(meta.id).consistent).toBe(false);

    // A newer build's layout is not guessed at, even when it looks readable.
    const future = { ...JSON.parse(JSON.stringify(built)), indexFormat: INDEX_FORMAT_VERSION + 1 };
    fs.writeFileSync(getProjectIndexPath(meta.id), JSON.stringify(future));
    expect(loadProjectIndex(meta.id)).toBeNull();
    expect(loadProjectIndexShared(meta.id).index).toBeNull();
    expect(checkPersistenceConsistency(meta.id)).toEqual({
      consistent: false,
      reason: "index structure invalid",
    });
  });
});

describe("one parse per index change", () => {
  function countIndexReads(id: string): () => number {
    const target = path.resolve(getProjectIndexPath(id));
    const realRead = fs.readFileSync.bind(fs);
    let reads = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (typeof p === "string" && path.resolve(p) === target) reads++;
      return (realRead as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync);
    return () => reads;
  }

  it("the consistency check and the shared load share one parse, whichever runs first", async () => {
    const { meta } = await buildSmall();
    invalidateIndexCache();
    const reads = countIndexReads(meta.id);
    expect(checkPersistenceConsistency(meta.id).consistent).toBe(true);
    const shared = loadProjectIndexShared(meta.id);
    expect(shared.cache).toBe("hit");
    expect(checkPersistenceConsistency(meta.id).consistent).toBe(true);
    expect(reads()).toBe(1);
  });

  it("a gated MCP call on an unchanged index parses nothing", async () => {
    const { meta } = await buildSmall();
    await callTool(root, "kai_search_code", { query: "alpha" }); // first shared load
    const reads = countIndexReads(meta.id);
    for (let i = 0; i < 3; i++) {
      const r = await callTool(root, "kai_search_code", { query: "alpha" });
      expect(r.json!.refreshOutcome).toBe("not-required");
    }
    expect(reads()).toBe(0);
  });

  it("caches a large index too (it used to be re-parsed twice per call above 24 MB)", async () => {
    const meta = registerProject(root);
    // ~30 MB: many files with long symbol signatures.
    saveProjectIndex(meta.id, syntheticIndex(meta, 2600, 10, 1000));
    expect(fs.statSync(getProjectIndexPath(meta.id)).size).toBeGreaterThan(25 * 1024 * 1024);
    expect(loadProjectIndexShared(meta.id).cache).toBe("miss");
    const again = loadProjectIndexShared(meta.id);
    expect(again.cache).toBe("hit");
    expect(again.index!.symbolIndex.s2599_9[0].filePath).toBe("src/f2599.ts");
  }, 120_000);

  perfTest(
    "loading a 10,000-file index: one cold parse, then cached",
    () => {
      const meta = registerProject(root);
      // Shaped like the synthetic TypeScript project measured for P3 (about 3.6 KB per file).
      saveProjectIndex(meta.id, syntheticIndex(meta, 10_000, 6, 300));
      invalidateIndexCache();
      const bytes = fs.statSync(getProjectIndexPath(meta.id)).size;
      recordPerf("index.json bytes per file", bytes / 10_000, "B", 6000);
      let t = performance.now();
      expect(loadProjectIndexShared(meta.id).cache).toBe("miss");
      const coldMs = performance.now() - t;
      t = performance.now();
      expect(checkPersistenceConsistency(meta.id).consistent).toBe(true);
      expect(loadProjectIndexShared(meta.id).cache).toBe("hit");
      const warmMs = performance.now() - t;
      expect(recordPerf("index load, cold", coldMs, "ms", 3000)).toBeLessThan(3000);
      expect(recordPerf("index load + consistency check, warm", warmMs, "ms", 50)).toBeLessThan(50);
      expect(bytes / 10_000).toBeLessThan(6000);
    },
    300_000
  );
});

describe("an index too large to save (P3)", () => {
  it("fails with a clear error, keeps the previous index, and leaves no temporary file", async () => {
    const { meta, built } = await buildSmall();
    const before = readRaw(meta.id);
    let caught: unknown;
    try {
      saveProjectIndex(meta.id, { ...built, snapshotId: "next" }, { maxIndexBytes: 1024 });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(IndexTooLargeError);
    const message = (caught as Error).message;
    expect(message).toContain("3 files");
    expect(message).toContain("KAI_MAX_INDEX_FILES");
    expect(message).toContain("previous map is kept");
    expect(readRaw(meta.id)).toBe(before);
    expect(fs.readdirSync(getProjectStorageDir(meta.id)).filter((f) => f.endsWith(".tmp"))).toEqual(
      []
    );
    expect(loadProjectIndex(meta.id)?.snapshotId).toBe(built.snapshotId);
  });
});
