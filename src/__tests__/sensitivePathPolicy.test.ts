import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { detectStaleIndexEntries, indexProject, loadProjectRules } from "../core/indexer";
import { registerProject, resolveCanonicalPath } from "../core/registry";
import { readIndexedSource } from "../core/retrieval";
import { toolGetDependencies, toolReadRange, type ToolContext } from "../core/mcpTools";
import { resolveChangedFilesAgainstRoot } from "../core/codeModeWorkflow";
import { checkRequestedPath, classifyRelPath } from "../core/securityPolicy";
import type { IndexedFile, ProjectIndex } from "../core/types";
import { callTool } from "./helpers/mcpCall";
import { FAKE } from "./helpers/fakeSecrets";
import { symlinkOrSkip } from "./helpers/symlink";

/**
 * SEC2-04 / ARCH2-03: sensitive paths were screened by three different name lists (the
 * indexer, retrieval and code mode) and two different content detectors, and the read
 * path did not look at folders at all, so a path one subsystem refused could be served
 * by another (an older or hand-edited index naming `.git/config`, a credential name only
 * one list knew, a rule file linked to `.env`). Every path below now gets one verdict from
 * the shared policy, and each subsystem is checked against it.
 */

let home = "";
let root = "";
const savedHome = process.env.KAI_HOME;
const MARK = "SENSITIVE_MARKER_" + "7f3a";

/** Credential files and folders, each holding the marker. None may be indexed or read. */
const SENSITIVE_FILES = [
  ".env",
  ".env.local",
  ".envrc",
  ".git-credentials",
  ".pgpass",
  ".npmrc",
  "config/credentials.json",
  "config/service-account-prod.json",
  "infra/terraform.tfstate",
  "infra/prod.tfvars",
  "keys/id_ed25519",
  "keys/server.pem",
  "keys/release.jks",
  "deploy/kubeconfig",
];
/** Excluded or hidden folders. Not indexed; not readable through any path either. */
const EXCLUDED_FILES = [
  ".git/config",
  ".ssh/config",
  ".aws/credentials",
  ".github/workflows/ci.ts",
  "node_modules/pkg/index.ts",
  "dist/bundle.ts",
  "src/.cache/x.ts",
];

function write(rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-sens-home-"));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-sens-proj-")));
  process.env.KAI_HOME = home;
  write("src/a.ts", "export function alpha(): number { return 1; }\n");
  write("src/noext", "plain text without an extension\n");
  write("src/empty.ts", "");
  write(".eslintrc.js", "module.exports = {};\n");
  write("AGENTS.md", "# Rules\nBe nice.\n");
  for (const rel of [...SENSITIVE_FILES, ...EXCLUDED_FILES]) {
    write(rel, `export const ${MARK} = "${FAKE.password}";\n`);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedHome;
  for (const d of [home, root]) fs.rmSync(d, { recursive: true, force: true });
});

function fakeEntry(index: ProjectIndex, rel: string): IndexedFile {
  return { ...index.files["src/a.ts"], relativePath: rel, canonicalPath: path.join(root, rel) };
}

describe("one policy, every subsystem (SEC2-04 / ARCH2-03)", () => {
  it("discovery → indexing: credential files and excluded folders are never indexed", async () => {
    const index = await indexProject(registerProject(root));
    const files = Object.keys(index.files);
    for (const rel of [...SENSITIVE_FILES, ...EXCLUDED_FILES]) {
      expect(files, rel).not.toContain(rel);
    }
    expect(Object.keys(index.symbolIndex)).not.toContain(MARK);
    // Ordinary files, including hidden FILES at the root and files without an
    // extension, are still indexed.
    expect(files).toEqual(
      expect.arrayContaining(["src/a.ts", "src/noext", "src/empty.ts", ".eslintrc.js", "AGENTS.md"])
    );
    // The freshness walk uses the same verdicts, so none of these reads as "new".
    expect(detectStaleIndexEntries(index).newFiles).toEqual([]);
  });

  it("discovery → reading: kai_read_range refuses every one, as written", async () => {
    await indexProject(registerProject(root));
    for (const rel of [...SENSITIVE_FILES, ...EXCLUDED_FILES]) {
      const read = await callTool(root, "kai_read_range", {
        filePath: rel,
        startLine: 1,
        endLine: 3,
      });
      expect(JSON.stringify(read.res), rel).not.toContain(MARK);
      expect(read.error?.message ?? "", rel).toMatch(/Access denied|not found in index/);
    }
    const ok = await callTool(root, "kai_read_range", {
      filePath: "src/a.ts",
      startLine: 1,
      endLine: 1,
    });
    expect(ok.text).toContain("export function alpha");
  });

  it("external file-context access: kai_get_dependencies applies the same check", async () => {
    await indexProject(registerProject(root));
    for (const rel of [".git/config", ".env", "node_modules/pkg/index.ts"]) {
      const deps = await callTool(root, "kai_get_dependencies", { filePath: rel });
      expect(deps.error?.message ?? "", rel).toMatch(/Access denied/);
    }
  });

  it("an older or hand-edited index naming such a file cannot be read through it", async () => {
    const meta = registerProject(root);
    const index = await indexProject(meta);
    const forgedFiles: Record<string, IndexedFile> = { ...index.files };
    for (const rel of [...SENSITIVE_FILES, ...EXCLUDED_FILES])
      forgedFiles[rel] = fakeEntry(index, rel);
    const forged: ProjectIndex = { ...index, files: forgedFiles };

    // The snippet / symbol reader.
    for (const rel of [...SENSITIVE_FILES, ...EXCLUDED_FILES]) {
      const r = readIndexedSource(forged, rel);
      expect(r.status, rel).toBe("untrusted");
      expect(r.content, rel).toBeUndefined();
    }
    expect(readIndexedSource(forged, "src/a.ts").status).toBe("ok");

    // The range reader and the dependency tool, called directly with the forged index.
    const ctx: ToolContext = {
      meta,
      index: forged,
      canonicalRoot: resolveCanonicalPath(root),
      gate: { freshness: "fresh", refreshOutcome: "not-required" },
      maxBytes: 64 * 1024,
      wrapperBytes: 100,
    };
    for (const rel of [...SENSITIVE_FILES, ...EXCLUDED_FILES]) {
      const out = toolReadRange(ctx, { filePath: rel, startLine: 1, endLine: 2 });
      expect(JSON.stringify(out), rel).not.toContain(MARK);
      expect(toolGetDependencies(ctx, { filePath: rel }).kind, rel).toBe("error");
    }
  });

  it("code-mode path hints refuse credential paths, as written and as resolved", () => {
    const res = resolveChangedFilesAgainstRoot(
      [
        ".git-credentials",
        ".git/config",
        "infra/terraform.tfstate",
        "src/a.ts",
        "dist/bundle.ts",
        "../x.ts",
      ],
      root
    );
    expect(res.accepted).toEqual(["src/a.ts", "dist/bundle.ts"]);
    const reasons = Object.fromEntries(res.rejected.map((r) => [r.path, r.reason]));
    expect(reasons[".git-credentials"]).toBe("sensitive or excluded file");
    expect(reasons[".git/config"]).toBe("sensitive or excluded file");
    expect(reasons["infra/terraform.tfstate"]).toBe("sensitive or excluded file");
    expect(reasons["../x.ts"]).toBe("path traversal");
  });

  it("every subsystem's verdict on a sensitive path matches the shared policy", async () => {
    const index = await indexProject(registerProject(root));
    for (const rel of SENSITIVE_FILES) {
      expect(classifyRelPath(rel, "file"), rel).toEqual({ allowed: false, reason: "sensitive" });
      expect(checkRequestedPath(rel, root).ok, rel).toBe(false);
      expect(Object.keys(index.files), rel).not.toContain(rel);
      expect(resolveChangedFilesAgainstRoot([rel], root).accepted, rel).toEqual([]);
    }
  });
});

describe("platform differences and edge cases (SEC2-04)", () => {
  it("case variants of excluded folders are refused where the file system ignores case", async () => {
    await indexProject(registerProject(root));
    const variant = "NODE_MODULES/pkg/index.ts";
    const read = await callTool(root, "kai_read_range", {
      filePath: variant,
      startLine: 1,
      endLine: 1,
    });
    // On Windows and macOS this names the real node_modules file; on Linux it names
    // nothing. Either way nothing is served.
    expect(JSON.stringify(read.res)).not.toContain(MARK);
    expect(read.error).toBeDefined();
    if (process.platform === "win32" || process.platform === "darwin") {
      expect(checkRequestedPath(variant, root)).toEqual({ ok: false, reason: "excluded" });
    }
    // Credential names are matched without case everywhere.
    expect(checkRequestedPath(".ENV", root).ok).toBe(false);
  });

  it("relative, absolute, traversal and Windows-separator spellings cannot reach a sensitive file", async () => {
    await indexProject(registerProject(root));
    for (const spelled of [
      "./.env",
      "src/../.env",
      "src\\..\\.env",
      path.join(root, ".env"),
      "src/./../.git/config",
      ".git\\config",
    ]) {
      const read = await callTool(root, "kai_read_range", {
        filePath: spelled,
        startLine: 1,
        endLine: 1,
      });
      expect(JSON.stringify(read.res), spelled).not.toContain(MARK);
      expect(read.error, spelled).toBeDefined();
    }
  });

  it("a permission error while reading fails closed (nothing served, nothing indexed)", async () => {
    write("src/locked.ts", `export const LOCKED = "${MARK}";\n`);
    const realOpen = fs.openSync.bind(fs);
    vi.spyOn(fs, "openSync").mockImplementation(((p: unknown, ...rest: unknown[]) => {
      if (typeof p === "string" && p.endsWith("locked.ts")) {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      }
      return (realOpen as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.openSync);
    const index = await indexProject(registerProject(root));
    expect(Object.keys(index.files)).not.toContain("src/locked.ts");
    expect(index.skipped?.["src/locked.ts"]?.reason).toBe("unreadable");
    const forged = {
      ...index,
      files: { ...index.files, "src/locked.ts": fakeEntry(index, "src/locked.ts") },
    };
    const r = readIndexedSource(forged, "src/locked.ts");
    expect(r.status).not.toBe("ok");
    expect(r.content).toBeUndefined();
  });

  it("large and binary files are not read whole or served", async () => {
    write("src/big.ts", "// " + "x".repeat(600 * 1024) + "\n");
    write("src/blob.ts", Buffer.from([0x61, 0x00, 0x62, 0x00]) as unknown as string);
    const index = await indexProject(registerProject(root));
    expect(Object.keys(index.files)).not.toContain("src/big.ts");
    expect(Object.keys(index.files)).not.toContain("src/blob.ts");
    const forged = {
      ...index,
      files: {
        ...index.files,
        "src/big.ts": fakeEntry(index, "src/big.ts"),
        "src/blob.ts": fakeEntry(index, "src/blob.ts"),
      },
    };
    expect(readIndexedSource(forged, "src/big.ts").status).toBe("too_large");
    expect(readIndexedSource(forged, "src/blob.ts").status).toBe("binary");
  });

  it("a file replaced while being read is refused, not followed", async () => {
    const index = await indexProject(registerProject(root));
    const realLstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const st = (realLstat as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o);
      if (String(p).endsWith("a.ts")) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          ino: typeof st.ino === "bigint" ? st.ino + 1n : -1,
        });
      }
      return st;
    }) as typeof fs.lstatSync);
    const r = readIndexedSource(index, "src/a.ts");
    expect(r.status).toBe("untrusted");
    expect(r.content).toBeUndefined();
  });
});

describe("project rule files (SEC2-04)", () => {
  it("are loaded when ordinary, refused when they hold a credential", () => {
    expect(loadProjectRules(root).join("\n")).toContain("Be nice.");
    write("CLAUDE.md", `# Rules\nkey: ${FAKE.aws}\n`);
    const rules = loadProjectRules(root).join("\n");
    expect(rules).not.toContain(FAKE.aws);
    expect(rules).toContain("Be nice.");
  });

  it("a rule file that links to a credential file is not loaded (needs file symlinks)", (ctx) => {
    fs.rmSync(path.join(root, "AGENTS.md"));
    symlinkOrSkip(ctx, path.join(root, ".env"), path.join(root, "AGENTS.md"), "file");
    expect(loadProjectRules(root).join("\n")).not.toContain(MARK);
  });

  it("a rule file that links into .git is not loaded (needs file symlinks)", (ctx) => {
    fs.rmSync(path.join(root, "AGENTS.md"));
    symlinkOrSkip(ctx, path.join(root, ".git", "config"), path.join(root, "AGENTS.md"), "file");
    expect(loadProjectRules(root).join("\n")).not.toContain(MARK);
  });
});
