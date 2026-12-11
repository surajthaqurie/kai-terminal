import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  IgnoreRules,
  PatternListMatcher,
  ProjectIgnoreMatcher,
  compileIgnoreText,
  compiledIgnoreCacheSize,
  defaultIgnoreCase,
  readIgnoreFileWithinRoot,
} from "../core/gitignore";
import { detectStaleIndexEntries, indexProject, matchesIgnorePattern } from "../core/indexer";
import { registerProject } from "../core/registry";
import { classifyRelPath, evaluateWalkEntry } from "../core/securityPolicy";

/**
 * REL2-05: the hand-written .gitignore matcher read only the root `.gitignore`, skipped
 * every `!` rule, let `*` match across `/`, matched an anchored `/x` at any depth, applied
 * `dir/` rules to files, had no `?`, `[...]` or escapes, and built a new RegExp for every
 * pattern, path and prefix. It is replaced by node-ignore's pattern compiler plus git's
 * per-directory precedence (`src/core/gitignore.ts`).
 */

/** A matcher over a fake tree of ignore files: `{ "": rootText, "sub": subText }`. */
function treeMatcher(files: Record<string, string>, extraPatterns?: string[]) {
  const reads: string[] = [];
  const m = new ProjectIgnoreMatcher("/fake-root", {
    ignoreCase: false,
    extraPatterns,
    readIgnoreFile: (dirRel, name) => {
      reads.push(`${dirRel}|${name}`);
      return name === ".gitignore" ? (files[dirRel] ?? null) : null;
    },
  });
  return { m, reads };
}

const list = (patterns: string[]) => new PatternListMatcher(patterns, false);

describe("gitignore patterns (one file)", () => {
  it("ignores basic files and leaves others", () => {
    const m = list(["debug.log", "*.tmp"]);
    expect(m.ignoresPath("debug.log", "file")).toBe(true);
    expect(m.ignoresPath("src/debug.log", "file")).toBe(true);
    expect(m.ignoresPath("src/a.tmp", "file")).toBe(true);
    expect(m.ignoresPath("src/a.ts", "file")).toBe(false);
  });

  it("skips comments and blank lines; `\\#` is a literal hash", () => {
    const m = list(["# a comment", "", "   ", "\\#notes.md"]);
    expect(m.ignoresPath("# a comment", "file")).toBe(false);
    expect(m.ignoresPath("#notes.md", "file")).toBe(true);
    expect(m.ignoresPath("notes.md", "file")).toBe(false);
  });

  it("ignores directories and everything under them; `dir/` matches directories only", () => {
    const m = list(["build/"]);
    expect(m.ignoresPath("build", "dir")).toBe(true);
    expect(m.ignoresPath("build/out/app.js", "file")).toBe(true);
    expect(m.ignoresPath("pkg/build/x.js", "file")).toBe(true);
    // A FILE named build is not a directory: the old matcher ignored it too.
    expect(m.ignoresPath("build", "file")).toBe(false);
    expect(m.ignoresPath("src/build", "file")).toBe(false);
  });

  it("supports negation, last match wins", () => {
    const m = list(["*.log", "!keep.log", "secret/*", "!secret/public.txt"]);
    expect(m.ignoresPath("a.log", "file")).toBe(true);
    expect(m.ignoresPath("keep.log", "file")).toBe(false);
    expect(m.ignoresPath("logs/keep.log", "file")).toBe(false);
    expect(m.ignoresPath("secret/x.txt", "file")).toBe(true);
    expect(m.ignoresPath("secret/public.txt", "file")).toBe(false);
    const later = list(["!keep.log", "*.log"]);
    expect(later.ignoresPath("keep.log", "file")).toBe(true);
  });

  it("cannot re-include a file whose parent directory is excluded", () => {
    const m = list(["out/", "!out/keep.ts"]);
    expect(m.ignoresPath("out/keep.ts", "file")).toBe(true);
  });

  it("anchors patterns that start with or contain a slash", () => {
    const m = list(["/root-only.txt", "docs/internal"]);
    expect(m.ignoresPath("root-only.txt", "file")).toBe(true);
    // The old matcher matched an anchored pattern at any depth.
    expect(m.ignoresPath("sub/root-only.txt", "file")).toBe(false);
    expect(m.ignoresPath("docs/internal", "dir")).toBe(true);
    expect(m.ignoresPath("docs/internal/a.md", "file")).toBe(true);
    expect(m.ignoresPath("x/docs/internal/a.md", "file")).toBe(false);
  });

  it("`*` and `?` never cross `/`; `[...]` matches one character", () => {
    const m = list(["src/*.gen.ts", "file?.txt", "img[0-9].png"]);
    expect(m.ignoresPath("src/a.gen.ts", "file")).toBe(true);
    // The old matcher turned `*` into `.*` and matched across directories.
    expect(m.ignoresPath("src/deep/a.gen.ts", "file")).toBe(false);
    expect(m.ignoresPath("file1.txt", "file")).toBe(true);
    expect(m.ignoresPath("file12.txt", "file")).toBe(false);
    expect(m.ignoresPath("img7.png", "file")).toBe(true);
    expect(m.ignoresPath("imgx.png", "file")).toBe(false);
  });

  it("supports `**` at the start, the end and in the middle", () => {
    const m = list(["**/cache", "logs/**", "a/**/z.txt"]);
    expect(m.ignoresPath("cache", "dir")).toBe(true);
    expect(m.ignoresPath("deep/er/cache/f", "file")).toBe(true);
    expect(m.ignoresPath("logs/a/b.txt", "file")).toBe(true);
    expect(m.ignoresPath("a/z.txt", "file")).toBe(true);
    expect(m.ignoresPath("a/b/c/z.txt", "file")).toBe(true);
    expect(m.ignoresPath("b/a/z.txt", "file")).toBe(false);
  });

  it("supports escaped special characters", () => {
    const m = list(["\\!important.txt", "what\\?.md", "star\\*.md", "trailing\\ "]);
    expect(m.ignoresPath("!important.txt", "file")).toBe(true);
    expect(m.ignoresPath("what?.md", "file")).toBe(true);
    expect(m.ignoresPath("whatX.md", "file")).toBe(false);
    expect(m.ignoresPath("star*.md", "file")).toBe(true);
    expect(m.ignoresPath("starfish.md", "file")).toBe(false);
    expect(m.ignoresPath("trailing ", "file")).toBe(true);
  });

  it("treats regex metacharacters in names literally", () => {
    const m = list(["a+b(c).txt", "x.y"]);
    expect(m.ignoresPath("a+b(c).txt", "file")).toBe(true);
    expect(m.ignoresPath("aab(c).txt", "file")).toBe(false);
    expect(m.ignoresPath("xzy", "file")).toBe(false);
  });

  it("skips malformed patterns safely and keeps the rest working", () => {
    const rules = IgnoreRules.fromLines(
      ["[z-a].txt", "[", "\\", "ok.txt", "**/**/**", "!", "[[:alpha:]]x"],
      false
    );
    expect(() => rules.test("anything", "file")).not.toThrow();
    const m = list(["[z-a].txt", "[", "\\", "ok.txt"]);
    expect(m.ignoresPath("ok.txt", "file")).toBe(true);
    expect(m.ignoresPath("other.txt", "file")).toBe(false);
    // Odd paths never throw either.
    for (const p of ["", ".", "./x", "../x", "/abs", "a//b", "C:\\x"]) {
      expect(() => m.ignoresPath(p, "file")).not.toThrow();
    }
  });

  it("follows the platform's case rule (git's core.ignorecase default)", () => {
    expect(defaultIgnoreCase("win32")).toBe(true);
    expect(defaultIgnoreCase("darwin")).toBe(true);
    expect(defaultIgnoreCase("linux")).toBe(false);
    expect(new PatternListMatcher(["Build/"], true).ignoresPath("build", "dir")).toBe(true);
    expect(new PatternListMatcher(["Build/"], false).ignoresPath("build", "dir")).toBe(false);
  });

  it("tests one path without its parents (the precise per-path test is in use)", () => {
    expect(IgnoreRules.compile("x", false).exactPerPathTest).toBe(true);
  });
});

describe("nested .gitignore files", () => {
  it("applies a nested file's patterns relative to its own directory", () => {
    const { m } = treeMatcher({ "": "*.log\n", pkg: "/local.txt\ngen/\n" });
    expect(m.ignoresPath("pkg/local.txt", "file")).toBe(true);
    expect(m.ignoresPath("local.txt", "file")).toBe(false);
    expect(m.ignoresPath("pkg/sub/local.txt", "file")).toBe(false);
    expect(m.ignoresPath("pkg/gen/x.ts", "file")).toBe(true);
    expect(m.ignoresPath("gen/x.ts", "file")).toBe(false);
    expect(m.ignoresPath("pkg/a.log", "file")).toBe(true); // the parent's rule still applies
  });

  it("a deeper file overrides its parents both ways", () => {
    const { m } = treeMatcher({ "": "*.log\n", keep: "!*.log\n", strict: "*.md\n" });
    expect(m.ignoresPath("a.log", "file")).toBe(true);
    expect(m.ignoresPath("keep/a.log", "file")).toBe(false);
    expect(m.ignoresPath("keep/deeper/a.log", "file")).toBe(false);
    expect(m.ignoresPath("strict/readme.md", "file")).toBe(true);
    expect(m.ignoresPath("readme.md", "file")).toBe(false);
  });

  it("a deeper file can re-include a directory a parent excluded (nothing above it excluded)", () => {
    const { m } = treeMatcher({ "": "a/b/\n", a: "!b/\n" });
    expect(m.ignoresPath("a/b", "dir")).toBe(false);
    expect(m.ignoresPath("a/b/c.ts", "file")).toBe(false);
  });

  it("rules inside an excluded directory cannot re-include anything", () => {
    const { m, reads } = treeMatcher({ "": "vendor/\n", vendor: "!*\n" });
    expect(m.ignoresPath("vendor/lib.ts", "file")).toBe(true);
    expect(reads.some((r) => r.startsWith("vendor|"))).toBe(false);
  });

  it("caller exclude patterns take precedence over every file", () => {
    const { m } = treeMatcher({ "": "!*.snap\n" }, ["*.snap", "fixtures/"]);
    expect(m.ignoresPath("x.snap", "file")).toBe(true);
    expect(m.ignoresPath("a/fixtures/f.ts", "file")).toBe(true);
  });

  it("reads each directory's ignore files once per matcher", () => {
    const { m, reads } = treeMatcher({ "": "*.log\n", a: "x\n" });
    for (let i = 0; i < 50; i++) {
      m.ignoresPath(`a/b/file${i}.ts`, "file");
      m.ignoresPath(`a/file${i}.log`, "file");
    }
    const counts = new Map<string, number>();
    for (const r of reads) counts.set(r, (counts.get(r) ?? 0) + 1);
    expect(Math.max(...counts.values())).toBe(1);
  });
});

describe("compilation and performance", () => {
  it("compiles a given rule text once and reuses it", () => {
    const text = `# perf ${Math.random()}\n*.log\n`;
    const before = compiledIgnoreCacheSize();
    const a = compileIgnoreText(text, false);
    const b = compileIgnoreText(text, false);
    expect(b).toBe(a);
    expect(compiledIgnoreCacheSize()).toBe(before + 1);
    expect(compileIgnoreText(text + "x\n", false)).not.toBe(a); // a changed file is recompiled
  });

  it("handles a large rule set over a large directory quickly and consistently", () => {
    const rules: string[] = [];
    for (let i = 0; i < 2000; i++) rules.push(i % 3 === 0 ? `gen${i}/` : `*.ext${i}`);
    rules.push("!keep.ext5");
    const m = new PatternListMatcher(rules, false);
    const paths: string[] = [];
    for (let d = 0; d < 20; d++) {
      for (let f = 0; f < 250; f++) paths.push(`dir${d}/sub/file${f}.ext${f % 40}`);
    }
    const start = performance.now();
    const first = paths.map((p) => m.ignoresPath(p, "file"));
    const second = paths.map((p) => m.ignoresPath(p, "file"));
    const ms = performance.now() - start;
    expect(second).toEqual(first);
    expect(first.filter(Boolean).length).toBeGreaterThan(0);
    expect(m.ignoresPath("dir0/keep.ext5", "file")).toBe(false);
    // Generous bound (the old matcher rebuilt 2000 RegExps per path); CI machines vary.
    expect(ms).toBeLessThan(20_000);
  });

  it("skips patterns that would make the regex backtrack for seconds (hostile .gitignore)", () => {
    // 255 characters: the longest name a file system allows.
    const name = "a".repeat(255);
    const hostile = IgnoreRules.fromLines(["a*a*a*a*a*a*a*a*a*a*b", "*a*a*a*b"], false);
    expect(hostile.ruleCount).toBe(0);
    expect(hostile.skippedCount).toBe(2);
    const m = list(["a*a*a*a*a*a*a*a*a*a*b", "x*y*z.log", "a/*/b/*/c/*/d/*", "**/x/**/y/**"]);
    const start = performance.now();
    expect(m.ignoresPath(name, "file")).toBe(false);
    expect(performance.now() - start).toBeLessThan(5_000);
    // Up to three stars in one segment, and any number across segments, still work.
    expect(m.ignoresPath("x1y2z.log", "file")).toBe(true);
    expect(m.ignoresPath("a/1/b/2/c/3/d/4", "file")).toBe(true);
    expect(m.ignoresPath("p/x/q/y/r", "file")).toBe(true);
  });
});

describe("the policy and the compatibility helpers", () => {
  it("matchesIgnorePattern keeps working for plain lists, with real gitignore semantics", () => {
    expect(matchesIgnorePattern("debug.log", "debug.log", ["*.log"])).toBe(true);
    expect(matchesIgnorePattern("keep.log", "keep.log", ["*.log", "!keep.log"])).toBe(false);
    expect(matchesIgnorePattern("a\\b\\c.tmp", "c.tmp", ["a/b/*.tmp"])).toBe(true);
  });

  it("classifyRelPath and evaluateWalkEntry take a matcher", () => {
    const { m } = treeMatcher({ "": "private/\n", pub: "*.secret\n" });
    expect(classifyRelPath("private/x.ts", "file", { ignore: m })).toEqual({
      allowed: false,
      reason: "ignored",
    });
    expect(classifyRelPath("pub/a.secret", "file", { ignore: m })).toEqual({
      allowed: false,
      reason: "ignored",
    });
    expect(classifyRelPath("a.secret", "file", { ignore: m })).toEqual({ allowed: true });
    expect(
      evaluateWalkEntry({
        canonicalRoot: "/fake-root",
        relPath: "pub/a.secret",
        name: "a.secret",
        isSymlink: false,
        canonical: "/fake-root/pub/a.secret",
        kind: "file",
        ignore: m,
      })
    ).toEqual({ allowed: false, reason: "ignored" });
  });
});

describe("indexing integration", () => {
  let home = "";
  let root = "";
  const savedHome = process.env.KAI_HOME;

  const write = (rel: string, content: string) => {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-gi-home-"));
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-gi-proj-")));
    process.env.KAI_HOME = home;
    write(".gitignore", "*.log\n/gen/\ntmp-*\n");
    write("src/app.ts", "export function app() { return 1; }\n");
    write("src/debug.log", "log\n");
    write("gen/out.ts", "export function GEN_LEAK() {}\n");
    write("src/gen/kept.ts", "export function nestedGenKept() {}\n");
    write("tmp-scratch.ts", "export function TMP_LEAK() {}\n");
    write("packages/api/.gitignore", "generated/\n!important.log\n");
    write("packages/api/generated/g.ts", "export function GENERATED_LEAK() {}\n");
    write("packages/api/important.log", "kept\n");
    write("packages/api/index.ts", "export function apiIndex() {}\n");
    write("packages/web/generated/g.ts", "export function webGeneratedKept() {}\n");
    write("node_modules/dep/index.ts", "export function NODE_MODULES_LEAK() {}\n");
    write(".env", "API_KEY=abc\n");
  });

  afterEach(() => {
    if (savedHome === undefined) delete process.env.KAI_HOME;
    else process.env.KAI_HOME = savedHome;
    for (const d of [home, root]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("honours nested .gitignore files, negation and anchoring, and keeps the existing exclusions", async () => {
    const index = await indexProject(registerProject(root));
    const files = Object.keys(index.files).sort();
    expect(files).toContain("src/app.ts");
    expect(files).toContain("src/gen/kept.ts"); // `/gen/` is anchored to the root
    expect(files).toContain("packages/api/index.ts");
    expect(files).toContain("packages/web/generated/g.ts"); // the nested rule stays in api/
    for (const leak of [
      "gen/out.ts",
      "tmp-scratch.ts",
      "packages/api/generated/g.ts",
      "src/debug.log",
      "node_modules/dep/index.ts",
      ".env",
    ]) {
      expect(files, leak).not.toContain(leak);
    }
    const names = Object.keys(index.symbolIndex);
    for (const leak of ["GEN_LEAK", "TMP_LEAK", "GENERATED_LEAK", "NODE_MODULES_LEAK"]) {
      expect(names).not.toContain(leak);
    }
  });

  it("applies caller exclude patterns on top of the ignore files", async () => {
    const index = await indexProject(registerProject(root), { excludePatterns: ["packages/"] });
    expect(Object.keys(index.files).some((f) => f.startsWith("packages/"))).toBe(false);
    expect(Object.keys(index.files)).toContain("src/app.ts");
  });

  it("repeated indexing is stable, and picks up an edited nested .gitignore", async () => {
    const meta = registerProject(root);
    const first = Object.keys((await indexProject(meta, { forceRebuild: true })).files).sort();
    const second = Object.keys((await indexProject(meta, { forceRebuild: true })).files).sort();
    expect(second).toEqual(first);
    // The freshness walk uses the same rules: nothing ignored shows up as new.
    expect(detectStaleIndexEntries(await indexProject(meta)).newFiles).toEqual([]);

    write("packages/api/.gitignore", "!important.log\n"); // generated/ is no longer ignored
    const third = Object.keys((await indexProject(meta, { forceRebuild: true })).files);
    expect(third).toContain("packages/api/generated/g.ts");
  });

  it("reads ignore files from the project's own directories only", () => {
    // (A link leading out of the project is covered in audit_production_security.test.ts.)
    expect(readIgnoreFileWithinRoot(root, "", ".gitignore")).toContain("*.log");
    expect(readIgnoreFileWithinRoot(root, "packages/api", ".gitignore")).toContain("generated/");
    expect(readIgnoreFileWithinRoot(root, "missing", ".gitignore")).toBeNull();
    expect(readIgnoreFileWithinRoot(root, "src", ".gitignore")).toBeNull();
    expect(readIgnoreFileWithinRoot(root, "../..", ".gitignore")).toBeNull();
  });

  it("indexes a large directory tree with many nested ignore files", async () => {
    for (let d = 0; d < 40; d++) {
      write(`big/d${d}/.gitignore`, `skip-${d}.ts\n`);
      for (let f = 0; f < 25; f++) write(`big/d${d}/f${f}.ts`, `export const v${d}_${f} = 1;\n`);
      write(`big/d${d}/skip-${d}.ts`, "export const SKIPPED = 1;\n");
    }
    const index = await indexProject(registerProject(root), { forceRebuild: true });
    const big = Object.keys(index.files).filter((f) => f.startsWith("big/") && f.endsWith(".ts"));
    expect(big.length).toBe(40 * 25);
    expect(big.some((f) => /skip-\d+\.ts$/.test(f))).toBe(false);
  });
});
