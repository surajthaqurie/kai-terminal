import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect } from "vitest";
import { ensureFreshIndex } from "../core/codeModeWorkflow";
import { detectStaleIndexEntries, indexProject } from "../core/indexer";
import { loadProjectIndexShared, registerProject } from "../core/registry";
import type { ProjectIndex, ProjectMeta } from "../core/types";
import { callTool } from "./helpers/mcpCall";
import { PERF_TIER, perfTest, recordPerf } from "./helpers/testTiers";

/**
 * P1 (perf tier): the freshness gate every graph read passes through must not cost a full
 * re-scan of the tree per call. A synthetic 10,000-file project is indexed once, then the warm
 * gate (nothing changed on disk) and a warm `kai_search_code` are timed. The ceilings are
 * generous: before the fix the gate re-hashed up to 200 files, stat'ed every file and re-walked
 * every directory on every call (2.45 s per call at 9.5k files on the audit machine).
 * Functional coverage of the same code (edits never hidden, new files found) is in
 * freshnessCache.test.ts.
 */

/** `KAI_PERF_GATE_FILES` resizes the project for a one-off measurement; the ceilings assume 10k. */
const FILES = Number(process.env.KAI_PERF_GATE_FILES) || 10_000;
const PER_DIR = 50;
/** Files edited "just before" the build, so their timestamps are racily clean. */
const RECENT = 300;

let kaiHome = "";
let project = "";
let savedHome: string | undefined;
let meta: ProjectMeta;
let index: ProjectIndex;

function buildProject(root: string): void {
  const old = new Date(Date.now() - 3_600_000);
  for (let i = 0; i < FILES; i++) {
    const dir = path.join(
      root,
      "src",
      `pkg${Math.floor(i / (PER_DIR * 10))}`,
      `mod${Math.floor(i / PER_DIR)}`
    );
    if (i % PER_DIR === 0) fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `f${i}.ts`);
    const prev = i % PER_DIR === 0 ? "" : `import { f${i - 1} } from "./f${i - 1}";\n`;
    fs.writeFileSync(
      file,
      `${prev}export function f${i}(x: number): number { return x + ${i}; }\n`
    );
    if (i >= RECENT) fs.utimesSync(file, old, old);
  }
  fs.mkdirSync(path.join(root, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
  fs.writeFileSync(path.join(root, ".gitignore"), "test-results/\n*.log\n");
}

function median(values: number[]): number {
  const s = values.slice().sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

async function timeIt(runs: number, fn: () => unknown): Promise<number> {
  const out: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await fn();
    out.push(performance.now() - t0);
  }
  return median(out);
}

describe.runIf(PERF_TIER)("freshness gate at scale", () => {
  beforeAll(async () => {
    savedHome = process.env.KAI_HOME;
    kaiHome = fs.mkdtempSync(path.join(os.tmpdir(), "kai-gate-scale-home-"));
    project = fs.mkdtempSync(path.join(os.tmpdir(), "kai-gate-scale-proj-"));
    process.env.KAI_HOME = kaiHome;
    buildProject(project);
    meta = registerProject(project);
    index = await indexProject(meta);
    expect(Object.keys(index.files).length).toBeGreaterThanOrEqual(FILES);
  }, 600_000);

  afterAll(() => {
    if (savedHome === undefined) delete process.env.KAI_HOME;
    else process.env.KAI_HOME = savedHome;
    fs.rmSync(kaiHome, { recursive: true, force: true });
    fs.rmSync(project, { recursive: true, force: true });
  });

  perfTest(
    "warm freshness gate on a 10k-file project stays under 1000 ms",
    async () => {
      const loaded = loadProjectIndexShared(meta.id).index as ProjectIndex;
      // Warm-up: the first check after a build may do the full walk once.
      const first = await ensureFreshIndex(meta, loaded);
      expect(first.refreshOutcome).toBe("not-required");
      const drift = await timeIt(5, () => detectStaleIndexEntries(loaded));
      recordPerf(`detectStaleIndexEntries warm, ${FILES} files`, drift, "ms", 1000);
      const gate = await timeIt(5, () => ensureFreshIndex(meta, loaded));
      expect(recordPerf(`ensureFreshIndex warm, ${FILES} files`, gate, "ms", 1000)).toBeLessThan(
        1000
      );
    },
    120_000
  );

  perfTest(
    "warm kai_search_code on a 10k-file project stays under 2000 ms",
    async () => {
      await callTool(project, "kai_search_code", { query: "f42" });
      const ms = await timeIt(5, async () => {
        const r = await callTool(project, "kai_search_code", { query: "f4242" });
        expect(r.json?.refreshOutcome).toBe("not-required");
      });
      expect(recordPerf(`kai_search_code warm call, ${FILES} files`, ms, "ms", 2000)).toBeLessThan(
        2000
      );
    },
    120_000
  );
});
