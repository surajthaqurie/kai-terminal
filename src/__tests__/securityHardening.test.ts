import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectIgnoreMatcher, readIgnoreFileWithinRoot } from "../core/gitignore";
import { detectStaleIndexEntries, indexProject, loadIgnorePatterns } from "../core/indexer";
import { registerProject } from "../core/registry";
import { readIndexedSource, usageExcerpt } from "../core/retrieval";
import {
  checkRequestedPath,
  classifyRelPath,
  evaluateWalkEntry,
  isExcludedDirName,
  isSensitiveDirName,
  isSensitiveFileName,
  readVerifiedFile,
  windowsNameForm,
} from "../core/securityPolicy";
import { symlinkOrSkip } from "./helpers/symlink";

/**
 * Final-audit hardening of the file-access policy: S2 (credential file names), S3 (NTFS
 * stream and trailing-dot names), S4 (`.gitignore` bypass through a directory link), S5
 * (a parent folder swapped for a link between the checks and the read; loaders that read
 * without the verified reader) and P6 (a symbol name used as a regular expression).
 */

let root = "";
let outside = "";
let home = "";
const savedHome = process.env.KAI_HOME;

function write(base: string, rel: string, content: string): void {
  const full = path.join(base, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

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
        fs.rmdirSync(full);
      }
    } else if (e.isDirectory()) {
      removeLinks(full);
    }
  }
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-harden-home-"));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-harden-proj-")));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-harden-out-")));
  process.env.KAI_HOME = home;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedHome;
  for (const d of [root, outside, home]) {
    removeLinks(d);
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe("S2: credential file names", () => {
  it("knows the `.env` variants and common credential files", () => {
    for (const name of [
      ".env-prod",
      ".env_local",
      ".env~",
      ".env.",
      ".env.bak",
      "prod.env",
      "secrets.env",
      "wp-config.php",
      ".my.cnf",
      ".mylogin.cnf",
      ".pgpass",
      ".vault_pass",
      ".vault-password.txt",
      "credentials.yaml",
      "credentials.ini",
      "secrets.ini",
      "secret.properties",
    ]) {
      expect(isSensitiveFileName(name), name).toBe(true);
    }
  });

  it("leaves look-alike source and ambiguous configuration alone (redaction covers those)", () => {
    for (const name of [
      ".environment.ts",
      ".envoy.yaml",
      "env.ts",
      "environment.prod.ts",
      "dotenv.config.js",
      "appsettings.json",
      "appsettings.Development.json",
      "wp-config-sample.php",
      "my.cnf",
      "secretary.go",
    ]) {
      expect(isSensitiveFileName(name), name).toBe(false);
    }
  });
});

describe("S3: NTFS stream and trailing-dot/space names", () => {
  it("judges a name in the form Windows opens", () => {
    expect(windowsNameForm(".env::$DATA")).toBe(".env");
    expect(windowsNameForm(".env:x")).toBe(".env");
    expect(windowsNameForm("server.pem. ")).toBe("server.pem");
    expect(windowsNameForm("a.ts")).toBe("a.ts");
    for (const name of ["server.pem.", "id_rsa.", ".npmrc ", ".env::$DATA", "tls.key:s"]) {
      expect(isSensitiveFileName(name), name).toBe(true);
    }
    expect(isSensitiveDirName(".git.")).toBe(true);
    expect(isExcludedDirName("node_modules. ", "linux")).toBe(true);
    expect(classifyRelPath(".ssh./id", "file", { platform: "win32" })).toEqual({
      allowed: false,
      reason: "sensitive",
    });
  });

  it("refuses a requested path with a stream suffix, on every platform", () => {
    write(root, ".env", "X=1\n");
    write(root, "src/a.ts", "export const a = 1;\n");
    for (const raw of [".env::$DATA", ".env:x", "src/a.ts:Zone.Identifier", "src:x/a.ts"]) {
      for (const platform of ["win32", "linux", "darwin"]) {
        expect(checkRequestedPath(raw, root, { platform }), `${raw} ${platform}`).toEqual({
          ok: false,
          reason: "invalid",
        });
      }
    }
    expect(checkRequestedPath("src/a.ts", root).ok).toBe(true);
  });

  it("refuses trailing dots and spaces on Windows; elsewhere judges the Windows form", () => {
    write(root, "src/a.ts", "export const a = 1;\n");
    for (const raw of [".env.", "src/a.ts.", "src /a.ts", "src./a.ts", "server.pem."]) {
      expect(checkRequestedPath(raw, root, { platform: "win32" }), raw).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
    expect(checkRequestedPath(".env.", root, { platform: "linux" })).toEqual({
      ok: false,
      reason: "sensitive",
    });
    expect(
      checkRequestedPath("notes.", root, { platform: "linux", allowMissing: true })
    ).toMatchObject({ ok: true });
  });
});

describe("S4: a link to a folder cannot bring an ignored file back", () => {
  function project(): void {
    write(root, ".gitignore", "config/local.ts\n");
    write(root, "config/local.ts", "export const LOCAL_ONLY_MARKER = 1;\n");
    write(root, "config/shared.ts", "export const sharedSetting = 1;\n");
    write(root, "src/a.ts", "export function alpha(): number { return 1; }\n");
  }

  it("the walk judges an entry under a followed link by its real path (pure policy)", () => {
    project();
    const ignore = new ProjectIgnoreMatcher(root);
    const entry = (name: string) =>
      evaluateWalkEntry({
        canonicalRoot: root,
        relPath: `cfg/${name}`,
        name,
        isSymlink: false,
        canonical: path.join(root, "config", name),
        kind: "file",
        ignore,
      });
    expect(entry("local.ts")).toEqual({ allowed: false, reason: "ignored" });
    expect(entry("shared.ts")).toEqual({ allowed: true });
  });

  it("is neither indexed, reported new, readable through the index, nor requestable", async (ctx) => {
    project();
    symlinkOrSkip(ctx, path.join(root, "config"), path.join(root, "cfg"), "junction");
    const index = await indexProject(registerProject(root));
    const keys = Object.keys(index.files);
    expect(keys.some((k) => k.endsWith("local.ts"))).toBe(false);
    expect(keys.some((k) => k.endsWith("shared.ts"))).toBe(true);
    expect(detectStaleIndexEntries(index).newFiles.filter((f) => f.endsWith("local.ts"))).toEqual(
      []
    );

    // A hand-edited (or older) index that names the ignored file through the link.
    const sharedKey = keys.find((k) => k.endsWith("shared.ts")) as string;
    const forged = structuredClone(index);
    forged.files["cfg/local.ts"] = {
      ...index.files[sharedKey],
      relativePath: "cfg/local.ts",
      canonicalPath: path.join(root, "config", "local.ts"),
    };
    const read = readIndexedSource(forged, "cfg/local.ts");
    expect(read.status).toBe("untrusted");
    expect(read.content).toBeUndefined();

    expect(checkRequestedPath("cfg/local.ts", root)).toEqual({ ok: false, reason: "ignored" });
    expect(checkRequestedPath("cfg/shared.ts", root).ok).toBe(true);
    expect(readIndexedSource(index, sharedKey).status).toBe("ok");
  });
});

describe("S5: reads that a swapped parent folder cannot redirect", () => {
  it("refuses a file whose parent folder became a link after it was resolved", (ctx) => {
    write(root, "sub/a.txt", "inside\n");
    write(outside, "other/a.txt", "OUTSIDE SECRET\n");
    const canonical = fs.realpathSync(path.join(root, "sub", "a.txt"));
    // The swap: the checked folder is moved away and a link to elsewhere takes its name.
    fs.renameSync(path.join(root, "sub"), path.join(root, "sub-moved"));
    symlinkOrSkip(ctx, path.join(outside, "other"), path.join(root, "sub"), "junction");
    for (const opts of [{ root }, {}]) {
      const r = readVerifiedFile(canonical, 1024, opts);
      expect(r.ok, JSON.stringify(opts)).toBe(false);
      if (!r.ok) expect(r.reason).toBe("changed");
    }
  });

  it("with a root, refuses a canonical path outside it", () => {
    write(outside, "x.txt", "elsewhere\n");
    const r = readVerifiedFile(path.join(outside, "x.txt"), 1024, { root });
    expect(r).toMatchObject({ ok: false, reason: "changed" });
    write(root, "y.txt", "here\n");
    const ok = readVerifiedFile(path.join(root, "y.txt"), 1024, { root });
    expect(ok.ok && ok.buf.toString()).toBe("here\n");
  });

  it("ignore files are read through the verified reader, never fs.readFileSync", () => {
    write(root, ".gitignore", "generated/\n");
    write(root, "src/.gitignore", "*.tmp\n");
    const spy = vi.spyOn(fs, "readFileSync");
    expect(loadIgnorePatterns(root)).toEqual(["generated/"]);
    expect(readIgnoreFileWithinRoot(root, "src", ".gitignore")).toBe("*.tmp\n");
    const ignoreReads = spy.mock.calls.filter((c) => String(c[0]).endsWith(".gitignore"));
    expect(ignoreReads).toEqual([]);
  });

  it("an ignore file over the cap is not read", () => {
    write(root, ".gitignore", "x\n".repeat(300 * 1024));
    expect(loadIgnorePatterns(root)).toEqual([]);
    expect(readIgnoreFileWithinRoot(root, "", ".gitignore")).toBeNull();
  });
});

describe("P6: symbol names are matched literally", () => {
  it("finds the usage of a name containing `$`", () => {
    const content = ["import { $fetch } from './api';", "", "const r = $fetch('/x');"].join("\n");
    expect(usageExcerpt(content, "$fetch", 10)).toMatchObject({ startLine: 1 });
    expect(usageExcerpt("const total = a$b + 1;\n", "a$b", 10)).toMatchObject({ startLine: 1 });
    // Regex characters are literal: `a.b` does not match `axb`.
    expect(usageExcerpt("const v = axb;\n", "a.b", 10)).toBeUndefined();
  });
});
