import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectStaleIndexEntries, indexProject } from "../core/indexer";
import { registerProject } from "../core/registry";
import { readIndexedSource } from "../core/retrieval";
import { callTool } from "./helpers/mcpCall";
import { symlinkOrSkip } from "./helpers/symlink";
import { skipTestWithout } from "./helpers/testTiers";

/**
 * SEC2-02: directory (and file) links could bypass the excluded-directory rules. The walk
 * judged a link only by its own name, so `docs -> .git`, `lib -> node_modules/pkg`,
 * `visible -> .hidden` or `public -> <gitignored folder>` were descended into and their
 * files indexed and served by the MCP tools. Now every link is judged by where it
 * resolves too, by the same shared policy in the indexer's walk, the freshness walk and
 * the MCP read path.
 *
 * Directory links are junctions on Windows (no elevation needed) and directory symlinks
 * on Linux and macOS. File links need Developer Mode (or elevation) on Windows; without
 * it those tests are skipped with the reason, and Linux/macOS CI runs them.
 */

let home = "";
let root = "";
let outside = "";
const savedHome = process.env.KAI_HOME;

/** Unlink every link under `dir` without following it, so cleanup never reaches a target. */
function removeLinks(dir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) {
      try {
        fs.rmSync(full, { recursive: false, force: true });
      } catch {
        try {
          fs.rmdirSync(full);
        } catch {
          fs.unlinkSync(full);
        }
      }
    } else if (e.isDirectory()) {
      removeLinks(full);
    }
  }
}

function write(base: string, rel: string, content: string): void {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const LEAKS = [
  "GIT_LEAK",
  "HIDDEN_LEAK",
  "fromNodeModules",
  "OUTSIDE_LEAK",
  "GENERATED_LEAK",
  "DIST_LEAK",
];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-symx-home-"));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-symx-proj-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-symx-out-")));
  process.env.KAI_HOME = home;
  write(root, "src/a.ts", "export function alpha(): number { return 1; }\n");
  write(root, "src/real/r.ts", "export function realThing(): number { return 2; }\n");
  write(root, "node_modules/pkg/index.ts", "export function fromNodeModules() {}\n");
  write(root, ".git/leak.ts", "export const GIT_LEAK = 1;\n");
  write(root, ".git/config", '[remote "origin"]\n\turl = https://example.invalid/r.git\n');
  write(root, ".hidden/h.ts", "export const HIDDEN_LEAK = 1;\n");
  write(root, "generated/g.ts", "export const GENERATED_LEAK = 1;\n");
  write(root, "dist/d.ts", "export const DIST_LEAK = 1;\n");
  write(root, ".gitignore", "generated/\n");
  write(outside, "o.ts", "export const OUTSIDE_LEAK = 1;\n");
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedHome;
  removeLinks(root);
  for (const d of [home, root, outside]) fs.rmSync(d, { recursive: true, force: true });
});

function symbolNames(index: Awaited<ReturnType<typeof indexProject>>): string[] {
  return Object.keys(index.symbolIndex);
}

function expectNoLeak(index: Awaited<ReturnType<typeof indexProject>>): void {
  const names = symbolNames(index);
  for (const leak of LEAKS) expect(names, leak).not.toContain(leak);
  for (const rel of Object.keys(index.files)) {
    expect(fs.readFileSync(path.join(root, rel), "utf-8"), rel).not.toMatch(
      /_LEAK|fromNodeModules/
    );
  }
}

describe("directory links cannot bypass exclusions (SEC2-02)", () => {
  it("a link to an excluded directory (node_modules) is not descended into", async (ctx) => {
    symlinkOrSkip(
      ctx,
      path.join(root, "node_modules", "pkg"),
      path.join(root, "src", "lib"),
      "junction"
    );
    const index = await indexProject(registerProject(root));
    expect(Object.keys(index.files).some((p) => p.startsWith("src/lib/"))).toBe(false);
    expectNoLeak(index);
    expect(symbolNames(index)).toContain("alpha");
  });

  it("a link to a hidden or VCS directory (.hidden, .git) is not descended into", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, ".hidden"), path.join(root, "visible"), "junction");
    symlinkOrSkip(ctx, path.join(root, ".git"), path.join(root, "docs"), "junction");
    const index = await indexProject(registerProject(root));
    expect(Object.keys(index.files).filter((p) => /^(visible|docs)\//.test(p))).toEqual([]);
    expectNoLeak(index);
  });

  it("a link to a .gitignored or build directory is not descended into", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, "generated"), path.join(root, "public"), "junction");
    symlinkOrSkip(ctx, path.join(root, "dist"), path.join(root, "src", "out-link"), "junction");
    const index = await indexProject(registerProject(root));
    expectNoLeak(index);
  });

  it("a link outside the project root is not descended into", async (ctx) => {
    symlinkOrSkip(ctx, outside, path.join(root, "escape"), "junction");
    const index = await indexProject(registerProject(root));
    expectNoLeak(index);
  });

  it("nested links are judged by their final target", async (ctx) => {
    // chain1 -> chain2 -> .git: the visible names say nothing, realpath says `.git`.
    symlinkOrSkip(ctx, path.join(root, ".git"), path.join(root, "chain2"), "junction");
    symlinkOrSkip(ctx, path.join(root, "chain2"), path.join(root, "chain1"), "junction");
    // A link inside an ordinary directory that leads into an excluded one.
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    symlinkOrSkip(
      ctx,
      path.join(root, "node_modules"),
      path.join(root, "src", "deep", "nm"),
      "junction"
    );
    const index = await indexProject(registerProject(root));
    expectNoLeak(index);
  });

  it("a broken link is skipped and does not make the scan partial", async (ctx) => {
    const gone = path.join(root, "soon-gone");
    fs.mkdirSync(gone);
    symlinkOrSkip(ctx, gone, path.join(root, "dangling"), "junction");
    fs.rmSync(gone, { recursive: true, force: true });
    const index = await indexProject(registerProject(root));
    expect(symbolNames(index)).toContain("alpha");
    expect(index.scan?.unreadableDirs).toBe(0);
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
  });

  it("a circular link (to an ancestor) terminates and indexes each file once", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, "src"), path.join(root, "src", "real", "loop"), "junction");
    const index = await indexProject(registerProject(root));
    expect(Object.keys(index.files).filter((p) => p.endsWith("a.ts"))).toHaveLength(1);
    expect(Object.keys(index.files).filter((p) => p.endsWith("r.ts"))).toHaveLength(1);
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
  });

  it("mutually circular links terminate", async (ctx) => {
    // loopA -> loopB -> loopA. Such a pair cannot be followed at all (realpath fails with
    // ELOOP, or on Windows refuses the junction), so the test helper, which skips links
    // it cannot follow, is not used here: an unfollowable link is the case under test.
    const a = path.join(root, "loopA");
    const b = path.join(root, "loopB");
    try {
      fs.symlinkSync(b, a, "junction");
      fs.symlinkSync(a, b, "junction");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EACCES" || code === "ENOSYS" || code === "ENOTSUP") {
        skipTestWithout(ctx, "symlinks", false, `links not permitted (${code})`);
      }
      throw err;
    }
    const index = await indexProject(registerProject(root));
    expect(symbolNames(index)).toContain("alpha");
    expectNoLeak(index);
    // Content that may exist behind an unresolvable link is not claimed as scanned.
    expect(index.scan?.complete).toBe(false);
    expect(detectStaleIndexEntries(index).newFiles).toEqual([]);
  });

  it("ordinary directories and in-project links to them keep working", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, "src", "real"), path.join(root, "alias-dir"), "junction");
    const index = await indexProject(registerProject(root));
    expect(symbolNames(index)).toEqual(expect.arrayContaining(["alpha", "realThing"]));
    // The real directory and its in-project link are one place: indexed once.
    expect(Object.keys(index.files).filter((p) => p.endsWith("r.ts"))).toHaveLength(1);
    expect(detectStaleIndexEntries(index).isStale).toBe(false);
  });

  it("the freshness walk agrees: links into excluded places never read as new files", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, ".git"), path.join(root, "docs"), "junction");
    symlinkOrSkip(ctx, path.join(root, "node_modules"), path.join(root, "nm"), "junction");
    symlinkOrSkip(ctx, path.join(root, "generated"), path.join(root, "public"), "junction");
    const index = await indexProject(registerProject(root));
    const drift = detectStaleIndexEntries(index);
    expect(drift.newFiles).toEqual([]);
    expect(drift.isStale).toBe(false);
  });

  it("the MCP tools cannot read or find anything behind such a link", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, ".git"), path.join(root, "docs"), "junction");
    symlinkOrSkip(ctx, path.join(root, "node_modules", "pkg"), path.join(root, "lib"), "junction");
    symlinkOrSkip(ctx, path.join(root, ".hidden"), path.join(root, "visible"), "junction");
    await indexProject(registerProject(root));
    for (const filePath of ["docs/leak.ts", "docs/config", "lib/index.ts", "visible/h.ts"]) {
      const read = await callTool(root, "kai_read_range", { filePath, startLine: 1, endLine: 5 });
      expect(JSON.stringify(read.res), filePath).not.toMatch(/_LEAK|fromNodeModules|origin/);
      expect(read.error ?? read.json?.error ?? read.res.error, filePath).toBeDefined();
    }
    const find = await callTool(root, "kai_find_symbol", { name: "GIT_LEAK" });
    expect(find.json?.foundCount ?? 0).toBe(0);
    const search = await callTool(root, "kai_search_code", { query: "GIT_LEAK HIDDEN_LEAK" });
    expect(search.text).not.toMatch(/export const (GIT|HIDDEN)_LEAK/);
  });
});

describe("file links cannot bypass exclusions (SEC2-02, needs file symlinks)", () => {
  it("links to files in excluded, hidden, ignored or VCS folders are not indexed or readable", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, ".git", "config"), path.join(root, "cfg.txt"), "file");
    symlinkOrSkip(ctx, path.join(root, ".git", "leak.ts"), path.join(root, "src", "g.ts"), "file");
    symlinkOrSkip(ctx, path.join(root, ".hidden", "h.ts"), path.join(root, "src", "h.ts"), "file");
    symlinkOrSkip(
      ctx,
      path.join(root, "node_modules", "pkg", "index.ts"),
      path.join(root, "src", "n.ts"),
      "file"
    );
    symlinkOrSkip(
      ctx,
      path.join(root, "generated", "g.ts"),
      path.join(root, "src", "gen.ts"),
      "file"
    );
    symlinkOrSkip(ctx, path.join(outside, "o.ts"), path.join(root, "src", "o.ts"), "file");
    const meta = registerProject(root);
    const index = await indexProject(meta);
    expectNoLeak(index);
    for (const rel of ["cfg.txt", "src/g.ts", "src/h.ts", "src/n.ts", "src/gen.ts", "src/o.ts"]) {
      expect(Object.keys(index.files), rel).not.toContain(rel);
      const read = await callTool(root, "kai_read_range", {
        filePath: rel,
        startLine: 1,
        endLine: 3,
      });
      expect(JSON.stringify(read.res), rel).not.toMatch(/_LEAK|fromNodeModules|origin/);
    }
    // Even an index that lists such a link (older or hand-edited) does not serve it.
    const forged = {
      ...index,
      files: {
        ...index.files,
        "src/g.ts": { ...index.files["src/a.ts"], relativePath: "src/g.ts" },
      },
    };
    expect(readIndexedSource(forged, "src/g.ts").status).toBe("untrusted");
    expect(detectStaleIndexEntries(index).newFiles).toEqual([]);
  });

  it("a link to an ordinary file is still indexed and readable", async (ctx) => {
    symlinkOrSkip(ctx, path.join(root, "src", "a.ts"), path.join(root, "alias.ts"), "file");
    await indexProject(registerProject(root));
    const read = await callTool(root, "kai_read_range", {
      filePath: "alias.ts",
      startLine: 1,
      endLine: 1,
    });
    expect(JSON.stringify(read.res)).toContain("export function alpha");
  });
});
