import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureFreshIndex, refreshIndexShared } from "../core/codeModeWorkflow";
import { indexProject } from "../core/indexer";
import { loadProjectIndex, ProjectLock, registerProject } from "../core/registry";

// Every agent session runs its own MCP server; when the graph goes stale they
// must share one rebuild instead of each scanning the tree in turn.

let kaiHome: string;
let project: string;
let savedKaiHome: string | undefined;

beforeEach(() => {
  savedKaiHome = process.env.KAI_HOME;
  kaiHome = fs.mkdtempSync(path.join(os.tmpdir(), "kai-shared-home-"));
  project = fs.mkdtempSync(path.join(os.tmpdir(), "kai-shared-proj-"));
  fs.writeFileSync(path.join(project, "a.ts"), "export function alpha() { return 1; }\n");
  process.env.KAI_HOME = kaiHome;
});

afterEach(() => {
  if (savedKaiHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedKaiHome;
  fs.rmSync(kaiHome, { recursive: true, force: true });
  fs.rmSync(project, { recursive: true, force: true });
});

/** Change a.ts so the published graph reads as stale. */
function editSource(): void {
  const file = path.join(project, "a.ts");
  fs.writeFileSync(file, "export function alpha() { return 2; }\nexport const beta = 3;\n");
  const later = new Date(Date.now() + 5_000);
  fs.utimesSync(file, later, later);
}

describe("shared index refresh", () => {
  it("stamps when the scan started", async () => {
    const before = Date.now();
    const built = await indexProject(registerProject(project));
    expect(Date.parse(built.scanStartedAt ?? "")).toBeGreaterThanOrEqual(before);
    expect(loadProjectIndex(built.meta.id)?.scanStartedAt).toBe(built.scanStartedAt);
  });

  it("reuses a snapshot scanned after the staleness was seen, and rebuilds an older one", async () => {
    const meta = registerProject(project);
    const seenAt = Date.now();
    const first = await indexProject(meta);

    const reused = await indexProject(meta, { reuseIfScannedSince: seenAt });
    expect(reused.snapshotId).toBe(first.snapshotId);

    const rebuilt = await indexProject(meta, { reuseIfScannedSince: Date.now() + 1_000 });
    expect(rebuilt.snapshotId).not.toBe(first.snapshotId);
  });

  it("never reuses for a forced rebuild", async () => {
    const meta = registerProject(project);
    const first = await indexProject(meta);
    const forced = await indexProject(meta, { forceRebuild: true, reuseIfScannedSince: 0 });
    expect(forced.snapshotId).not.toBe(first.snapshotId);
  });

  it("concurrent stale reads in one server share one rebuild", async () => {
    const meta = registerProject(project);
    const original = await indexProject(meta);
    editSource();

    const stale = loadProjectIndex(meta.id);
    const results = await Promise.all([
      ensureFreshIndex(meta, stale),
      ensureFreshIndex(meta, stale),
      ensureFreshIndex(meta, stale),
    ]);

    const ids = new Set(results.map((r) => r.index?.snapshotId));
    expect(ids.size).toBe(1);
    expect(ids.has(original.snapshotId)).toBe(false);
    for (const r of results) {
      expect(r.refreshOutcome).toBe("refreshed");
      expect(r.freshnessAfter).toBe("fresh");
    }
    expect(Object.keys(results[0].index?.symbolIndex ?? {})).toContain("beta");
  });

  it("waits for another session's build without blocking, then reuses it", async () => {
    const meta = registerProject(project);
    await indexProject(meta);
    editSource();

    // Another session holds the lock and is about to build.
    const other = new ProjectLock(meta.id);
    expect(other.acquire(1000)).toBe(true);
    const seenAt = Date.now();

    let ticks = 0;
    const ticker = setInterval(() => ticks++, 20);
    let otherBuild: Promise<{ snapshotId?: string | null }> | undefined;
    setTimeout(() => {
      other.release();
      otherBuild = indexProject(meta);
    }, 300);

    try {
      const ours = await refreshIndexShared(meta, seenAt);
      expect(otherBuild).toBeDefined();
      const theirs = await otherBuild!;
      expect(ours.snapshotId).toBe(theirs.snapshotId);
      // The wait polled asynchronously: timers kept firing meanwhile.
      expect(ticks).toBeGreaterThan(5);
    } finally {
      clearInterval(ticker);
      other.release();
    }
  });
});
