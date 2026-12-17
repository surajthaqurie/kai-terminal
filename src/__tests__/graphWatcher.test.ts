import { describe, it, expect, beforeEach, afterEach } from "vitest";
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

    const refreshed = new Promise<string>((resolve) => {
      const watcher = startGraphWatcher(projectDir, {
        debounceMs: 100,
        onRefresh: (outcome) => {
          watcher.close();
          resolve(outcome);
        },
        log: () => {},
      });
      // Edit after the watcher is armed (new file => untracked => stale).
      setTimeout(() => {
        fs.writeFileSync(path.join(projectDir, "src", "b.ts"), "export const b = 2;\n");
      }, 100);
    });

    expect(await refreshed).toBe("refreshed");
    const after = loadProjectIndex(meta.id);
    expect(after?.files["src/b.ts"]).toBeDefined();
    expect(getGraphFreshness(after)).toBe("fresh");
  }, 20000);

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
  }, 20000);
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
    await new Promise((r) => setTimeout(r, 100));
    act();
    await new Promise((r) => setTimeout(r, ms));
  } finally {
    watcher.close();
  }
  return refreshes;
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
    }, 20000);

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
    }, 20000);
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
      fs.mkdirSync(path.join(projectDir, "src", "later"));
      await new Promise((r) => setTimeout(r, 1000));
      const before = refreshes;
      fs.writeFileSync(path.join(projectDir, "src", "later", "l.ts"), "export const l = 1;\n");
      await new Promise((r) => setTimeout(r, 2000));
      expect(refreshes).toBeGreaterThan(before);
      expect(loadProjectIndex(meta.id)?.files["src/later/l.ts"]).toBeDefined();
    } finally {
      watcher.close();
    }
  }, 20000);
});
