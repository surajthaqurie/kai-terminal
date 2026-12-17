import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { indexProject } from "../core/indexer";
import { getGraphFreshness } from "../core/codeModeWorkflow";
import { registerProject, loadProjectIndex } from "../core/registry";
import {
  isWatchRelevantChange,
  isWatchRelevantPath,
  listWatchDirectories,
  startGraphWatcher,
} from "../core/graphWatcher";
import { ProjectIgnoreMatcher } from "../core/gitignore";

let savedKaiHome: string | undefined;
let isolatedKaiHome: string;
let projectDir: string;

beforeEach(() => {
  savedKaiHome = process.env.KAI_HOME;
  isolatedKaiHome = fs.mkdtempSync(path.join(os.tmpdir(), "kai-home-"));
  process.env.KAI_HOME = isolatedKaiHome;
  // Canonical, as the watcher passes it on (macOS keeps its temp folder behind a link, /var).
  projectDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-watch-")));
  fs.mkdirSync(path.join(projectDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "src", "a.ts"), "export const a = 1;\n");
});

afterEach(() => {
  if (savedKaiHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedKaiHome;
  fs.rmSync(isolatedKaiHome, { recursive: true, force: true });
  fs.rmSync(projectDir, { recursive: true, force: true });
});

/**
 * Repeats `write` (given a new number each time, so the content differs) until `done`. A watch
 * need not deliver yet when `fs.watch` returns: macOS starts its event stream in the background,
 * and restarts it for every watch added, so a single early change can go unseen.
 */
async function writeUntil(write: (n: number) => void, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 15000;
  for (let n = 0; !done(); n++) {
    if (Date.now() > deadline) throw new Error("the watcher reported no change within 15 s");
    write(n);
    for (let i = 0; i < 20 && !done(); i++) await new Promise((r) => setTimeout(r, 25));
  }
}

/** Waits until the watcher delivers events, then until the refreshes that caused are over. */
async function waitUntilWatching(refreshes: () => number): Promise<void> {
  const start = refreshes();
  await writeUntil(
    (n) => fs.writeFileSync(path.join(projectDir, "src", "armed.ts"), `export const n = ${n};\n`),
    () => refreshes() > start
  );
  await waitUntilQuiet(refreshes);
}

/** Waits until no refresh has finished for a second. */
async function waitUntilQuiet(refreshes: () => number): Promise<void> {
  let last = -1;
  while (last !== refreshes()) {
    last = refreshes();
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe("isWatchRelevantPath", () => {
  it("ignores excluded and dot directories, keeps source paths", () => {
    expect(isWatchRelevantPath(path.join("node_modules", "x", "index.js"))).toBe(false);
    expect(isWatchRelevantPath(path.join("src", "dist", "out.js"))).toBe(false);
    expect(isWatchRelevantPath(path.join(".git", "HEAD"))).toBe(false);
    expect(isWatchRelevantPath(path.join("src", "a.ts"))).toBe(true);
    expect(isWatchRelevantPath(".gitignore")).toBe(true);
    expect(isWatchRelevantPath("")).toBe(true);
  });
});

describe("startGraphWatcher", () => {
  it("refreshes a stale graph after an external edit without any MCP read", async () => {
    const meta = registerProject(projectDir);
    await indexProject(meta);
    expect(getGraphFreshness(loadProjectIndex(meta.id))).toBe("fresh");

    let refreshed: string | undefined;
    const watcher = startGraphWatcher(projectDir, {
      debounceMs: 100,
      onRefresh: (outcome) => {
        watcher.close();
        refreshed = outcome;
      },
      log: () => {},
    });
    try {
      // A new file => untracked => stale.
      await writeUntil(
        (n) => fs.writeFileSync(path.join(projectDir, "src", "b.ts"), `export const b = ${n};\n`),
        () => refreshed !== undefined
      );
    } finally {
      watcher.close();
    }

    expect(refreshed).toBe("refreshed");
    const after = loadProjectIndex(meta.id);
    expect(after?.files["src/b.ts"]).toBeDefined();
    expect(getGraphFreshness(after)).toBe("fresh");
  }, 40000);

  it("does nothing for changes inside excluded directories and stops on close", async () => {
    const meta = registerProject(projectDir);
    await indexProject(meta);
    let refreshes = 0;
    const watcher = startGraphWatcher(projectDir, {
      debounceMs: 50,
      onRefresh: () => refreshes++,
      log: () => {},
    });
    fs.mkdirSync(path.join(projectDir, "node_modules", "pkg"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, "node_modules", "pkg", "i.js"), "x");
    await new Promise((r) => setTimeout(r, 500));
    expect(refreshes).toBe(0);

    watcher.close();
    fs.writeFileSync(path.join(projectDir, "src", "c.ts"), "export const c = 3;\n");
    await new Promise((r) => setTimeout(r, 500));
    expect(refreshes).toBe(0);
  }, 40000);
});

/** A project with folders the index never reads next to ordinary ones. */
function layOutNoise(): void {
  fs.writeFileSync(path.join(projectDir, ".gitignore"), "test-results/\n");
  for (const dir of [
    "src/sub",
    "node_modules/pkg/lib",
    ".git/objects",
    "dist",
    "test-results/run1",
    ".cache",
  ]) {
    fs.mkdirSync(path.join(projectDir, ...dir.split("/")), { recursive: true });
  }
}

/** How many refreshes a watcher ran within `ms` after `act`. */
async function refreshesAfter(
  platform: string | undefined,
  act: () => void,
  ms: number
): Promise<number> {
  const meta = registerProject(projectDir);
  await indexProject(meta);
  let refreshes = 0;
  const watcher = startGraphWatcher(projectDir, {
    debounceMs: 50,
    platform,
    onRefresh: () => refreshes++,
    log: () => {},
  });
  try {
    await waitUntilWatching(() => refreshes);
    const before = refreshes;
    act();
    await new Promise((r) => setTimeout(r, ms));
    return refreshes - before;
  } finally {
    watcher.close();
  }
}

describe("P5: only folders the index can reach count", () => {
  it("selects the folders to watch one by one: never excluded, hidden or ignored ones", () => {
    layOutNoise();
    const { dirs, truncated } = listWatchDirectories(projectDir);
    expect(truncated).toBe(false);
    expect([...dirs].sort()).toEqual(["", "src", "src/sub"]);
    expect(listWatchDirectories(projectDir, { maxDirs: 2 })).toEqual({
      dirs: ["", "src"],
      truncated: true,
    });
  });

  it("judges an event by the project's ignore rules too", () => {
    layOutNoise();
    const ignore = new ProjectIgnoreMatcher(projectDir);
    expect(isWatchRelevantChange("test-results/run1/report.json", ignore)).toBe(false);
    expect(isWatchRelevantChange("test-results", ignore)).toBe(false);
    expect(isWatchRelevantChange("node_modules/pkg/lib/x.js", ignore)).toBe(false);
    expect(isWatchRelevantChange("src/sub/a.ts", ignore)).toBe(true);
    expect(isWatchRelevantChange("", ignore)).toBe(true);
  });

  for (const platform of ["linux", undefined]) {
    const label = platform
      ? "per-folder watching (Linux)"
      : `native watching (${process.platform})`;

    it(`${label}: a change in a gitignored or excluded folder triggers no refresh`, async () => {
      layOutNoise();
      const n = await refreshesAfter(
        platform,
        () => {
          fs.writeFileSync(path.join(projectDir, "test-results", "run1", "out.json"), "{}");
          fs.writeFileSync(path.join(projectDir, "node_modules", "pkg", "lib", "i.js"), "x");
        },
        600
      );
      expect(n).toBe(0);
    }, 40000);

    it(`${label}: a change in a nested source folder refreshes the graph`, async () => {
      layOutNoise();
      const n = await refreshesAfter(
        platform,
        () =>
          fs.writeFileSync(path.join(projectDir, "src", "sub", "n.ts"), "export const n = 1;\n"),
        2000
      );
      expect(n).toBeGreaterThan(0);
      const index = loadProjectIndex(registerProject(projectDir).id);
      expect(index?.files["src/sub/n.ts"]).toBeDefined();
    }, 40000);
  }

  it("per-folder watching picks up a folder created after it started", async () => {
    layOutNoise();
    const meta = registerProject(projectDir);
    await indexProject(meta);
    let refreshes = 0;
    const watcher = startGraphWatcher(projectDir, {
      debounceMs: 50,
      platform: "linux",
      onRefresh: () => refreshes++,
      log: () => {},
    });
    try {
      await waitUntilWatching(() => refreshes);
      const started = refreshes;
      fs.mkdirSync(path.join(projectDir, "src", "later"));
      await vi.waitFor(() => expect(refreshes).toBeGreaterThan(started), { timeout: 10000 });
      // Only a watch on the new folder itself can report what is written in it from here on.
      await waitUntilQuiet(() => refreshes);
      const before = refreshes;
      // One write only: on Windows, repeated ones also show up as a change of `src/later`
      // itself, which the watch on `src` reports.
      fs.writeFileSync(path.join(projectDir, "src", "later", "l.ts"), "export const l = 1;\n");
      await vi.waitFor(() => expect(refreshes).toBeGreaterThan(before), { timeout: 10000 });
      expect(loadProjectIndex(meta.id)?.files["src/later/l.ts"]).toBeDefined();
    } finally {
      watcher.close();
    }
  }, 40000);
});
