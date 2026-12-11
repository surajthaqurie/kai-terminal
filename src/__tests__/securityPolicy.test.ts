import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REDACTED,
  checkRequestedPath,
  classifyRelPath,
  evaluateWalkEntry,
  isExcludedDirName,
  isSecretName,
  isSensitiveContent,
  isSensitiveDirName,
  isSensitiveFileName,
  readVerifiedFile,
  redactSecrets,
  relativeWithinRoot,
  safeErrorMessage,
} from "../core/securityPolicy";
import { isSensitiveContent as indexerIsSensitiveContent, isSensitiveFile } from "../core/indexer";
import { isPotentialSecretPath } from "../core/retrieval";
import { FAKE } from "./helpers/fakeSecrets";

/**
 * Unit tests for the shared file-access security policy (Phase 1 Stage 3:
 * SEC2-02, SEC2-03, SEC2-04, ARCH2-03). Integration through the indexer, the
 * freshness walk and the MCP tools is in symlinkExclusion, signatureRedaction
 * and sensitivePathPolicy.
 *
 * Every secret here is synthetic (see helpers/fakeSecrets).
 */
const PK_BEGIN = "-----" + "BEGIN PRIVATE KEY-----";
const PK_END = "-----" + "END PRIVATE KEY-----";

describe("names (SEC2-04)", () => {
  it("knows credential, key and certificate file names, without case", () => {
    for (const name of [
      ".env",
      ".ENV",
      ".env.production",
      ".envrc",
      "id_rsa",
      "id_ed25519",
      "server.pem",
      "tls.KEY",
      "store.p12",
      "cert.pfx",
      "AuthKey_ABC.p8",
      "putty.ppk",
      "release.jks",
      "credentials.json",
      "credentials",
      "client_secret_123.apps.json",
      "secrets.yaml",
      "token.json",
      "service-account-prod.json",
      "terraform.tfstate",
      "terraform.tfstate.backup",
      "prod.tfvars",
      "kubeconfig",
      ".netrc",
      "_netrc",
      ".npmrc",
      ".pypirc",
      ".git-credentials",
      ".pgpass",
      ".htpasswd",
      ".s3cfg",
    ]) {
      expect(isSensitiveFileName(name), name).toBe(true);
      // The indexer's historical export is the same list.
      expect(isSensitiveFile(name), name).toBe(true);
    }
  });

  it("leaves ordinary source and configuration files alone", () => {
    for (const name of [
      "index.ts",
      "README.md",
      "package.json",
      "tsconfig.json",
      "config.yaml",
      "settings.toml",
      ".eslintrc.js",
      ".gitignore",
      "Makefile",
      "Dockerfile",
      "keyboard.ts",
      "tokenizer.py",
      "secretary.go",
      "environment.ts",
    ]) {
      expect(isSensitiveFileName(name), name).toBe(false);
    }
  });

  it("marks credential and VCS directories sensitive, any case", () => {
    for (const d of [".git", ".GIT", ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure"]) {
      expect(isSensitiveDirName(d), d).toBe(true);
    }
    expect(isSensitiveDirName("src")).toBe(false);
    expect(isSensitiveDirName(".github")).toBe(false);
  });

  it("excludes dependency, build and hidden directories, folding case only where the OS does", () => {
    expect(isExcludedDirName("node_modules", "linux")).toBe(true);
    expect(isExcludedDirName(".github", "linux")).toBe(true);
    expect(isExcludedDirName("src", "linux")).toBe(false);
    // Windows and macOS file systems ignore case: Node_Modules IS node_modules there.
    expect(isExcludedDirName("Node_Modules", "win32")).toBe(true);
    expect(isExcludedDirName("DIST", "darwin")).toBe(true);
    // Linux is case-sensitive: `Build/` is a different, ordinary directory.
    expect(isExcludedDirName("Build", "linux")).toBe(false);
  });
});

describe("classifyRelPath (one verdict for every subsystem)", () => {
  it("allows ordinary files and nested ordinary directories", () => {
    expect(classifyRelPath("src/a.ts", "file")).toEqual({ allowed: true });
    expect(classifyRelPath("src/deep/er/b.ts", "file")).toEqual({ allowed: true });
    expect(classifyRelPath(".eslintrc.js", "file")).toEqual({ allowed: true });
    expect(classifyRelPath("", "dir")).toEqual({ allowed: true });
    expect(classifyRelPath("src", "dir")).toEqual({ allowed: true });
  });

  it("refuses credential files anywhere, and anything inside credential / VCS folders", () => {
    expect(classifyRelPath("config/.env.local", "file")).toEqual({
      allowed: false,
      reason: "sensitive",
    });
    expect(classifyRelPath(".git/config", "file")).toEqual({ allowed: false, reason: "sensitive" });
    expect(classifyRelPath("a/.ssh/known_hosts", "file")).toEqual({
      allowed: false,
      reason: "sensitive",
    });
    expect(classifyRelPath(".git", "dir")).toEqual({ allowed: false, reason: "sensitive" });
  });

  it("refuses paths through excluded or hidden folders, including nested ones", () => {
    for (const rel of [
      "node_modules/pkg/index.js",
      "src/node_modules/pkg/index.js",
      "packages/a/dist/out.js",
      ".github/workflows/ci.yml",
      "src/.hidden/x.ts",
    ]) {
      expect(classifyRelPath(rel, "file"), rel).toEqual({ allowed: false, reason: "excluded" });
    }
    expect(classifyRelPath("node_modules", "dir")).toEqual({ allowed: false, reason: "excluded" });
  });

  it("applies .gitignore patterns to every prefix of the path", () => {
    const ignorePatterns = ["generated/", "*.log", "secret-stuff"];
    expect(classifyRelPath("generated/x.ts", "file", { ignorePatterns })).toEqual({
      allowed: false,
      reason: "ignored",
    });
    expect(classifyRelPath("src/run.log", "file", { ignorePatterns })).toEqual({
      allowed: false,
      reason: "ignored",
    });
    expect(classifyRelPath("a/secret-stuff/b/c.ts", "file", { ignorePatterns })).toEqual({
      allowed: false,
      reason: "ignored",
    });
    expect(classifyRelPath("src/x.ts", "file", { ignorePatterns })).toEqual({ allowed: true });
  });

  it("treats Windows separators like POSIX ones and refuses `..`", () => {
    expect(classifyRelPath("node_modules\\pkg\\index.js", "file")).toEqual({
      allowed: false,
      reason: "excluded",
    });
    expect(classifyRelPath("src\\..\\..\\etc\\passwd", "file")).toEqual({
      allowed: false,
      reason: "invalid",
    });
  });

  it("folds case on Windows and macOS so `Node_Modules\\x` cannot slip past", () => {
    expect(classifyRelPath("Node_Modules/x.js", "file", { platform: "win32" })).toEqual({
      allowed: false,
      reason: "excluded",
    });
    expect(classifyRelPath("Build/x.js", "file", { platform: "linux" })).toEqual({
      allowed: true,
    });
  });

  it("isPotentialSecretPath (retrieval / code-mode) uses the same list and folders", () => {
    expect(isPotentialSecretPath("deploy/.git-credentials")).toBe(true);
    expect(isPotentialSecretPath(".ssh/config")).toBe(true);
    expect(isPotentialSecretPath("infra/terraform.tfstate")).toBe(true);
    expect(isPotentialSecretPath("src/a.ts")).toBe(false);
  });
});

describe("relativeWithinRoot", () => {
  it("returns the on-disk spelling below the root, or null outside it", () => {
    expect(relativeWithinRoot("/p", "/p/src/a.ts", "linux")).toBe("src/a.ts");
    expect(relativeWithinRoot("/p", "/p", "linux")).toBe("");
    expect(relativeWithinRoot("/p", "/pother/a.ts", "linux")).toBeNull();
    expect(relativeWithinRoot("/p", "/etc/passwd", "linux")).toBeNull();
  });

  it("compares case like the platform does", () => {
    expect(relativeWithinRoot("C:\\Proj", "c:\\proj\\Src\\A.ts", "win32")).toBe("Src/A.ts");
    expect(relativeWithinRoot("\\\\?\\C:\\Proj", "C:\\Proj\\a.ts", "win32")).toBe("a.ts");
    expect(relativeWithinRoot("/Proj", "/proj/a.ts", "linux")).toBeNull();
  });
});

describe("evaluateWalkEntry (SEC2-02)", () => {
  const base = {
    canonicalRoot: "/p",
    ignorePatterns: [] as string[],
    platform: "linux",
  };

  it("judges a link by its own name AND by where it resolves", () => {
    const link = (relPath: string, canonical: string, kind: "file" | "dir") =>
      evaluateWalkEntry({
        ...base,
        relPath,
        name: relPath.split("/").pop() as string,
        isSymlink: true,
        canonical,
        kind,
      });
    expect(link("docs", "/p/.git", "dir")).toEqual({ allowed: false, reason: "sensitive" });
    expect(link("lib", "/p/node_modules/pkg", "dir")).toEqual({
      allowed: false,
      reason: "excluded",
    });
    expect(link("vis", "/p/.hidden", "dir")).toEqual({ allowed: false, reason: "excluded" });
    expect(link("cfg.txt", "/p/.git/config", "file")).toEqual({
      allowed: false,
      reason: "sensitive",
    });
    expect(link("notes.txt", "/p/secrets/.env", "file")).toEqual({
      allowed: false,
      reason: "sensitive",
    });
    expect(link("escape", "/etc", "dir")).toEqual({ allowed: false, reason: "outside_root" });
    expect(link("alias", "/p/src/real", "dir")).toEqual({ allowed: true });
    expect(link("alias.ts", "/p/src/a.ts", "file")).toEqual({ allowed: true });
  });

  it("honours .gitignore on the link target too", () => {
    expect(
      evaluateWalkEntry({
        ...base,
        ignorePatterns: ["private/"],
        relPath: "public",
        name: "public",
        isSymlink: true,
        canonical: "/p/private",
        kind: "dir",
      })
    ).toEqual({ allowed: false, reason: "ignored" });
  });

  it("judges ordinary entries by name only (their parents were judged on the way in)", () => {
    const entry = (name: string, kind: "file" | "dir") =>
      evaluateWalkEntry({
        ...base,
        relPath: `src/${name}`,
        name,
        isSymlink: false,
        canonical: `/p/src/${name}`,
        kind,
      });
    expect(entry("a.ts", "file")).toEqual({ allowed: true });
    expect(entry("lib", "dir")).toEqual({ allowed: true });
    expect(entry(".env", "file")).toEqual({ allowed: false, reason: "sensitive" });
    expect(entry("node_modules", "dir")).toEqual({ allowed: false, reason: "excluded" });
    expect(entry(".cache", "dir")).toEqual({ allowed: false, reason: "excluded" });
  });
});

describe("checkRequestedPath (paths from MCP clients and code-mode hints)", () => {
  let root = "";
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-policy-req-")));
    fs.mkdirSync(path.join(root, "src"));
    fs.writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("accepts an ordinary relative path, with either separator", () => {
    expect(checkRequestedPath("src/a.ts", root)).toMatchObject({ ok: true, rel: "src/a.ts" });
    expect(checkRequestedPath("src\\a.ts", root)).toMatchObject({ ok: true, rel: "src/a.ts" });
  });

  it("refuses traversal, absolute, drive, UNC and null-byte paths", () => {
    for (const bad of [
      "../outside.ts",
      "src/../../outside.ts",
      "..\\outside.ts",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "C:relative.ts",
      "\\\\server\\share\\x.ts",
      "//server/share/x.ts",
      "src/a.ts\0.png",
      "",
      "   ",
    ]) {
      expect(checkRequestedPath(bad, root), JSON.stringify(bad)).toEqual({
        ok: false,
        reason: "invalid",
      });
    }
  });

  it("refuses sensitive and excluded paths as written, before touching the disk", () => {
    expect(checkRequestedPath(".env", root)).toEqual({ ok: false, reason: "sensitive" });
    expect(checkRequestedPath(".git/config", root)).toEqual({ ok: false, reason: "sensitive" });
    expect(checkRequestedPath("node_modules/x/index.js", root)).toEqual({
      ok: false,
      reason: "excluded",
    });
  });

  it("reports a missing path as unresolvable unless the caller allows missing paths", () => {
    expect(checkRequestedPath("src/gone.ts", root)).toEqual({
      ok: false,
      reason: "unresolvable",
    });
    expect(checkRequestedPath("src/gone.ts", root, { allowMissing: true })).toEqual({
      ok: true,
      rel: "src/gone.ts",
      canonical: null,
    });
  });
});

describe("readVerifiedFile (no link swapped in after the checks is followed)", () => {
  let dir = "";
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-policy-read-")));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reads an ordinary file, an empty file, and one without an extension", () => {
    fs.writeFileSync(path.join(dir, "a.ts"), "hello\n");
    fs.writeFileSync(path.join(dir, "empty.ts"), "");
    fs.writeFileSync(path.join(dir, "Makefile"), "all:\n");
    const a = readVerifiedFile(path.join(dir, "a.ts"), 1024);
    expect(a.ok && a.buf.toString()).toBe("hello\n");
    const e = readVerifiedFile(path.join(dir, "empty.ts"), 1024);
    expect(e.ok && e.buf.length).toBe(0);
    const m = readVerifiedFile(path.join(dir, "Makefile"), 1024);
    expect(m.ok && m.buf.toString()).toBe("all:\n");
  });

  it("refuses a file over the cap without reading it whole, a directory, and a missing path", () => {
    fs.writeFileSync(path.join(dir, "big.ts"), "x".repeat(4096));
    expect(readVerifiedFile(path.join(dir, "big.ts"), 1024)).toMatchObject({
      ok: false,
      reason: "too_large",
    });
    fs.mkdirSync(path.join(dir, "sub"));
    expect(readVerifiedFile(path.join(dir, "sub"), 1024)).toMatchObject({ ok: false });
    expect(readVerifiedFile(path.join(dir, "nope.ts"), 1024)).toEqual({
      ok: false,
      reason: "missing",
    });
  });

  it("refuses when the opened file is not the one the path names now (swapped meanwhile)", () => {
    fs.writeFileSync(path.join(dir, "a.ts"), "hello\n");
    const realLstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const st = (realLstat as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o);
      // The path now names a different file than the descriptor that was opened.
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        ino: typeof st.ino === "bigint" ? st.ino + 1n : -1,
      });
    }) as typeof fs.lstatSync);
    expect(readVerifiedFile(path.join(dir, "a.ts"), 1024)).toMatchObject({
      ok: false,
      reason: "changed",
    });
  });

  it("refuses when the path has become a link since it was opened", () => {
    fs.writeFileSync(path.join(dir, "a.ts"), "hello\n");
    const realLstat = fs.lstatSync.bind(fs);
    vi.spyOn(fs, "lstatSync").mockImplementation(((p: fs.PathLike, o?: unknown) => {
      const st = (realLstat as (p: fs.PathLike, o?: unknown) => fs.Stats)(p, o);
      return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
        isSymbolicLink: () => true,
      });
    }) as typeof fs.lstatSync);
    expect(readVerifiedFile(path.join(dir, "a.ts"), 1024)).toMatchObject({
      ok: false,
      reason: "changed",
    });
  });

  it("surfaces permission errors to the caller (which treats them as unreadable)", () => {
    fs.writeFileSync(path.join(dir, "locked.ts"), "x");
    vi.spyOn(fs, "openSync").mockImplementation(() => {
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    });
    expect(() => readVerifiedFile(path.join(dir, "locked.ts"), 1024)).toThrow(/EACCES/);
  });
});

describe("isSensitiveContent: one detector for indexing and reading (ARCH2-03)", () => {
  it("is the detector the indexer exports", () => {
    expect(indexerIsSensitiveContent).toBe(isSensitiveContent);
  });

  it("catches what either of the two old detectors caught", () => {
    const dsa = "-----" + "BEGIN DSA PRIVATE KEY-----\n" + FAKE.keyBody + "\n-----END";
    const pgp = "-----" + "BEGIN PGP PRIVATE KEY BLOCK-----\n" + FAKE.keyBody + "\n-----END PGP";
    const gitlab = "glpat" + "-" + "Zr8Kq2Mt7Lw4Xc9Vb3Nj";
    const assigned = 'apiKey = "' + "Zr8Kq2Mt7Lw4Xc9Vb3Nj6Ms" + '"';
    for (const content of [
      dsa,
      pgp,
      `const t = "${gitlab}";`,
      assigned,
      `key: ${FAKE.aws}`,
      `x = "${FAKE.github}"`,
      `x = "${FAKE.stripe}"`,
      `x = "${FAKE.google}"`,
    ]) {
      expect(isSensitiveContent(content), content).toBe(true);
    }
  });

  it("still lets documented placeholders and ordinary code through", () => {
    for (const content of [
      'const apiKey = "your-api-key-here-placeholder";',
      "export const AKIAIOSFODNN7EXAMPLE_DOC = 1;",
      "export function readToken(name: string): string { return name; }",
      "task-management-and-scheduling-service-config",
    ]) {
      expect(isSensitiveContent(content), content).toBe(false);
    }
  });
});

describe("redactSecrets (SEC2-03)", () => {
  it("names a secret by its last word, not by any word", () => {
    for (const n of [
      "DB_PASSWORD",
      "password",
      "dbPassword",
      "githubToken",
      "api_key",
      "apiKey",
      "SIGNING_KEY",
      "private-key",
      "clientSecret",
      "SENTRY_DSN",
      "connectionString",
      "accessToken",
    ]) {
      expect(isSecretName(n), n).toBe(true);
    }
    for (const n of [
      "tokenType",
      "TOKEN_KIND",
      "tokenizer",
      "passwordLabel",
      "secretName",
      "PASSWORD_MIN_LENGTH",
      "keyboard",
      "primaryKey",
      "bypass",
      "AUTH_TOKEN_URL",
    ]) {
      expect(isSecretName(n), n).toBe(false);
    }
  });

  it("removes literals assigned to secret names in every supported language", () => {
    const cases = [
      `export const DB_PASSWORD = "${FAKE.password}";`,
      `const config = { password: "${FAKE.password}" }`,
      `"password": "${FAKE.password}"`,
      `const API_KEY: &str = "${FAKE.password}";`,
      `API_TOKEN: str = '${FAKE.password}'`,
      `apiKey := "${FAKE.password}"`,
      `def connect(host, password="${FAKE.password}"):`,
      `function login(user: string, secret: string = "${FAKE.password}") {`,
      `private readonly clientSecret = \`${FAKE.password}\`;`,
    ];
    for (const c of cases) {
      const out = redactSecrets(c);
      expect(out, c).not.toContain(FAKE.password);
      expect(out, c).toContain(REDACTED);
    }
  });

  it("removes known token shapes wherever they appear", () => {
    for (const tok of [
      FAKE.aws,
      FAKE.github,
      FAKE.openai,
      FAKE.anthropic,
      FAKE.slack,
      FAKE.stripe,
      FAKE.google,
      FAKE.jwt,
    ]) {
      const out = redactSecrets(`const client = makeClient("${tok}");`);
      expect(out, tok).not.toContain(tok);
      expect(out).toContain("makeClient(");
    }
  });

  it("removes credentials inside URLs, Bearer headers and connection strings", () => {
    const url = redactSecrets(`const DATABASE_URL = "postgres://app:${FAKE.dbPass}@db:5432/app";`);
    expect(url).not.toContain(FAKE.dbPass);
    const urlOnly = redactSecrets(`connect("mongodb://admin:${FAKE.dbPass}@mongo/x")`);
    expect(urlOnly).not.toContain(FAKE.dbPass);
    expect(urlOnly).toContain("mongodb://admin:<redacted>@mongo/x");
    const bearer = redactSecrets(
      `headers = { Authorization: "Bearer ${FAKE.dbPass}${FAKE.dbPass}" }`
    );
    expect(bearer).not.toContain(FAKE.dbPass);
    const ado = redactSecrets(`cs = "Server=db;User Id=sa;Password=${FAKE.dbPass};"`);
    expect(ado).not.toContain(FAKE.dbPass);
    expect(ado).toContain("Server=db;User Id=sa;");
  });

  it("removes a multi-line private key body and keeps the header", () => {
    const text = `const KEY_PEM = \`${PK_BEGIN}\n${FAKE.keyBody}\n${PK_END}\`;`;
    const out = redactSecrets(text);
    expect(out).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw");
    expect(out).toContain("PRIVATE KEY");
  });

  it("handles several secrets in one text", () => {
    const text = `const a = { password: "${FAKE.password}", token: "${FAKE.github}", url: "redis://:${FAKE.dbPass}@r" };`;
    const out = redactSecrets(text);
    for (const s of [FAKE.password, FAKE.github, FAKE.dbPass]) expect(out).not.toContain(s);
  });

  it("redacts a secret cut off by a length limit (unterminated literal or short token)", () => {
    expect(redactSecrets(`const DB_PASSWORD = "${FAKE.password.slice(0, 9)}`)).not.toContain(
      FAKE.password.slice(0, 9)
    );
    const cut = FAKE.github.slice(0, 14);
    expect(redactSecrets(`const t = "${cut}`)).not.toContain(cut);
  });

  it("keeps ordinary code, types, numbers, templates and placeholders", () => {
    for (const text of [
      "export function add(a: number, b: number): number",
      'const GREETING = "hello world";',
      'const TOKEN_KIND = "identifier";',
      'type Tok = "token" | "secret";',
      "function connect(password: string, opts?: Options): Promise<Conn>",
      'const password = process.env["DB_PASSWORD"];',
      "const API_KEY = `${process.env.API_KEY}`;",
      'const apiKey = "<your-api-key>";',
      'const DB_PASSWORD = "example-password";',
      "export const MAX_TOKENS = 4096;",
      'if (token === "") return;',
      'import { x } from "@scope/pkg";',
      'const HOME = "https://example.com:8443/path";',
    ]) {
      expect(redactSecrets(text), text).toBe(text);
    }
  });

  it("is idempotent", () => {
    const once = redactSecrets(`const DB_PASSWORD = "${FAKE.password}"; // ${FAKE.github}`);
    expect(redactSecrets(once)).toBe(once);
  });

  it("keeps error messages free of secret values", () => {
    const err = new Error(
      `Unexpected token in JSON at "${FAKE.github}" near password: "${FAKE.password}"`
    );
    const msg = safeErrorMessage(err);
    expect(msg).not.toContain(FAKE.github);
    expect(msg).not.toContain(FAKE.password);
    expect(msg).toContain("Unexpected token in JSON");
    expect(safeErrorMessage("x".repeat(2000)).length).toBeLessThanOrEqual(500);
  });
});
