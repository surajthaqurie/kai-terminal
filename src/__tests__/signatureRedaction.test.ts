import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { extractSymbolsAndDeps, indexProject } from "../core/indexer";
import { EXTRACTOR_VERSION } from "../core/symbolExtractor";
import { getProjectIndexPath, registerProject, resolveCanonicalPath } from "../core/registry";
import { readIndexedSource } from "../core/retrieval";
import { toolFindSymbol, toolGetDependencies, type ToolContext } from "../core/mcpTools";
import { callTool } from "./helpers/mcpCall";
import { FAKE } from "./helpers/fakeSecrets";

/**
 * SEC2-03: symbol signatures are copied from the source text, so a literal in a
 * declaration (`export const DB_PASSWORD = "..."`) was stored in the project index on
 * disk and returned by kai_find_symbol / kai_search_code / kai_get_context. The file
 * itself is not a "credential file" (no high-confidence token), so it is indexed; only
 * the secret VALUE must never enter a signature. All secrets here are synthetic.
 */

const PK_BEGIN = "-----" + "BEGIN PRIVATE KEY-----";
const PK_END = "-----" + "END PRIVATE KEY-----";

/** Values that must never appear in a signature, the index, or a tool result. */
const SECRETS = [FAKE.password, FAKE.dbPass, "Hq7!pW2zR9", "Lm4$Kd8nX3", "Vt6#Jc1sB0"];

const TS_SOURCE = [
  `export const DB_PASSWORD = "${FAKE.password}";`,
  `export const config = { apiKey: "Hq7!pW2zR9", region: "eu-west-1" };`,
  `export function connect(host: string, password = "Lm4$Kd8nX3"): string { return host; }`,
  `export const DATABASE_URL = "postgres://app:${FAKE.dbPass}@db:5432/app";`,
  `export class Client { private clientSecret = "Vt6#Jc1sB0"; send(): void {} }`,
  `export const GREETING = "hello world";`,
  `export function add(a: number, b: number): number { return a + b; }`,
  `import mod from "https://deploy:${FAKE.dbPass}@deno.example/x/mod.ts";`,
  "",
].join("\n");

const PY_SOURCE = [
  `DB_PASSWORD = "${FAKE.password}"`,
  `GREETING = "hello world"`,
  `def connect(host, password="Lm4$Kd8nX3"):`,
  `    return host`,
  "",
].join("\n");

const RS_SOURCE = [
  `pub const API_TOKEN: &str = "${FAKE.password}";`,
  `pub const GREETING: &str = "hello world";`,
  `pub fn login(user: &str) -> bool { !user.is_empty() }`,
  "",
].join("\n");

const GO_SOURCE = [
  `package app`,
  ``,
  `const apiSecret = "${FAKE.password}"`,
  `var dsn = "mysql://root:${FAKE.dbPass}@tcp(db:3306)/app"`,
  `const Greeting = "hello world"`,
  ``,
  `func Login(user string) bool { return user != "" }`,
  "",
].join("\n");

function expectNoSecret(text: string, where: string): void {
  for (const s of SECRETS) expect(text, `${where} leaks ${s}`).not.toContain(s);
}

describe("extractor: signatures carry no secret values (all languages)", () => {
  it("is a new extractor revision, so older stored signatures are re-extracted", () => {
    expect(EXTRACTOR_VERSION).toBeGreaterThanOrEqual(8);
  });

  // The Python and Rust scanners build signatures from the lexed text, where string
  // contents are blanked, and stop at the `=`: they never carried a literal. The
  // TypeScript/JavaScript and Go scanners copy the declaration text, initialiser included.
  for (const [language, file, source, copiesLiterals] of [
    ["typescript", "src/config.ts", TS_SOURCE, true],
    ["python", "app/settings.py", PY_SOURCE, false],
    ["rust", "src/lib.rs", RS_SOURCE, false],
    ["go", "app/app.go", GO_SOURCE, true],
  ] as const) {
    it(`${language}: no secret in any signature or import, names kept`, () => {
      const out = extractSymbolsAndDeps(source, file, language);
      expectNoSecret(JSON.stringify(out), language);
      const names = out.symbols.map((s) => s.name);
      expect(names.length).toBeGreaterThan(1);
      const sigs = out.symbols.map((s) => s.signature ?? "").join("\n");
      if (copiesLiterals) {
        expect(sigs).toContain("<redacted>");
        // Useful information survives: an ordinary literal is not touched.
        expect(sigs).toContain("hello world");
      }
    });
  }

  it("typescript: keeps parameter lists, types and import paths usable", () => {
    const out = extractSymbolsAndDeps(TS_SOURCE, "src/config.ts", "typescript");
    const byName = new Map(out.symbols.map((s) => [s.name, s.signature ?? ""]));
    expect(byName.get("add")).toContain("add(a: number, b: number): number");
    expect(byName.get("connect")).toContain("connect(host: string, password =");
    expect(byName.get("DB_PASSWORD")).toBe('export const DB_PASSWORD = "<redacted>";');
    const dep = out.dependencies.find((d) => d.targetSpecifier.includes("deno.example"));
    expect(dep?.targetSpecifier).toBe("https://deploy:<redacted>@deno.example/x/mod.ts");
  });

  it("typescript: multi-line private key material in a template literal is removed", () => {
    const body = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\nggSjAgEAAoIBAQC7Vt2Kq9Zr4Lm8Xc3Vb6Nj";
    const src = `export const SIGNING_PEM = \`${PK_BEGIN}\n${body}\n${PK_END}\`;\n`;
    const out = extractSymbolsAndDeps(src, "src/k.ts", "typescript");
    const sig = out.symbols.find((s) => s.name === "SIGNING_PEM")?.signature ?? "";
    expect(sig).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw");
    expect(sig).not.toContain("ggSjAgEAAoIBAQC7Vt2Kq9Zr4Lm8Xc3Vb6Nj");
    expect(sig).toContain("SIGNING_PEM");
  });

  it("a secret near the length limit is redacted before it is cut", () => {
    const pad = "x".repeat(90);
    const src = `export const ${pad.toUpperCase().slice(0, 40)}_PASSWORD = "${FAKE.password}${FAKE.password}";\n`;
    const out = extractSymbolsAndDeps(src, "src/long.ts", "typescript");
    const sig = out.symbols[0]?.signature ?? "";
    expect(sig).not.toContain(FAKE.password.slice(0, 6));
  });
});

describe("end to end: index on disk and MCP results (SEC2-03)", () => {
  let home = "";
  let root = "";
  const savedHome = process.env.KAI_HOME;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-sigred-home-"));
    root = fs.mkdtempSync(path.join(os.tmpdir(), "kai-sigred-proj-"));
    process.env.KAI_HOME = home;
    const write = (rel: string, content: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), content);
    };
    write("src/config.ts", TS_SOURCE);
    write("app/settings.py", PY_SOURCE);
    write("src/lib.rs", RS_SOURCE);
    write("app/app.go", GO_SOURCE);
    // Configuration formats: indexed (no signatures are generated for them) ...
    write("deploy/values.yaml", `db:\n  password: "${FAKE.dbPass}"\n  host: db\n`);
    write("deploy/settings.toml", `[db]\npassword = "${FAKE.dbPass}"\n`);
    // ... unless they hold a high-confidence credential, then they are not indexed at all.
    write("deploy/ci.json", JSON.stringify({ token: FAKE.github, name: "ci" }));
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.KAI_HOME;
    else process.env.KAI_HOME = savedHome;
    for (const d of [home, root]) fs.rmSync(d, { recursive: true, force: true });
  });

  it("file → indexing → signature: the index written to disk holds no secret value", async () => {
    const meta = registerProject(root);
    const index = await indexProject(meta, { forceRebuild: true });
    expect(Object.keys(index.files)).toEqual(
      expect.arrayContaining(["src/config.ts", "app/settings.py", "src/lib.rs", "app/app.go"])
    );
    expect(Object.keys(index.symbolIndex)).toEqual(
      expect.arrayContaining(["DB_PASSWORD", "connect", "API_TOKEN", "apiSecret", "GREETING"])
    );
    const onDisk = fs.readFileSync(getProjectIndexPath(meta.id), "utf-8");
    expectNoSecret(onDisk, "index.json");
    expect(onDisk).not.toContain(FAKE.github);
    expect(onDisk).toContain("<redacted>");
  });

  it("configuration formats: no signatures, and a credential file is neither indexed nor readable", async () => {
    const meta = registerProject(root);
    const index = await indexProject(meta, { forceRebuild: true });
    expect(index.files["deploy/values.yaml"]?.symbols ?? []).toEqual([]);
    expect(index.files["deploy/settings.toml"]?.symbols ?? []).toEqual([]);
    expect(Object.keys(index.files)).not.toContain("deploy/ci.json");
    expect(index.skipped?.["deploy/ci.json"]?.reason).toBe("sensitive_content");
    const read = await callTool(root, "kai_read_range", {
      filePath: "deploy/ci.json",
      startLine: 1,
      endLine: 1,
    });
    expect(JSON.stringify(read.res)).not.toContain(FAKE.github);
  });

  it("sensitive file → signature: a file with a real token yields no symbols at all", async () => {
    fs.writeFileSync(
      path.join(root, "src", "keys.ts"),
      `export const GITHUB = "${FAKE.github}";\nexport function useKeys() {}\n`
    );
    const index = await indexProject(registerProject(root), { forceRebuild: true });
    expect(Object.keys(index.files)).not.toContain("src/keys.ts");
    expect(Object.keys(index.symbolIndex)).not.toContain("useKeys");
  });

  it("kai_find_symbol, kai_plan_task and kai_get_dependencies return redacted values", async () => {
    await indexProject(registerProject(root), { forceRebuild: true });
    const find = await callTool(root, "kai_find_symbol", { name: "DB_PASSWORD" });
    expect(find.json?.foundCount).toBeGreaterThanOrEqual(2);
    expectNoSecret(find.text, "kai_find_symbol");
    expect(find.text).toContain("<redacted>");

    const conn = await callTool(root, "kai_find_symbol", { name: "connect" });
    expectNoSecret(conn.text, "kai_find_symbol connect");
    expect(conn.text).toContain("connect(host: string, password =");

    const plan = await callTool(root, "kai_plan_task", {
      task: "change the database password handling in connect",
    });
    expect(plan.error).toBeUndefined();
    expectNoSecret(JSON.stringify(plan.json?.symbols ?? []), "kai_plan_task symbols");
    expectNoSecret(JSON.stringify(plan.json?.dependencies ?? []), "kai_plan_task dependencies");

    const deps = await callTool(root, "kai_get_dependencies", { filePath: "src/config.ts" });
    expectNoSecret(deps.text, "kai_get_dependencies");
    expect(deps.text).toContain("deno.example");
  });

  it("a snapshot written before redaction is redacted on the way out", async () => {
    const meta = registerProject(root);
    const index = await indexProject(meta, { forceRebuild: true });
    // Simulate an older snapshot: the stored signature still carries the literal.
    const sym = index.symbolIndex["DB_PASSWORD"][0];
    const old = {
      ...index,
      symbolIndex: {
        ...index.symbolIndex,
        DB_PASSWORD: [{ ...sym, signature: `export const DB_PASSWORD = "${FAKE.password}";` }],
      },
      files: {
        ...index.files,
        "src/config.ts": {
          ...index.files["src/config.ts"],
          dependencies: index.files["src/config.ts"].dependencies.map((d) => ({
            ...d,
            targetSpecifier: d.targetSpecifier.replace("<redacted>", FAKE.dbPass),
          })),
        },
      },
    };
    const ctx: ToolContext = {
      meta,
      index: old,
      canonicalRoot: resolveCanonicalPath(root),
      gate: { freshness: "fresh", refreshOutcome: "not-required" },
      maxBytes: 64 * 1024,
      wrapperBytes: 100,
    };
    const found = toolFindSymbol(ctx, { name: "DB_PASSWORD" });
    expectNoSecret(JSON.stringify(found), "toolFindSymbol (old snapshot)");
    const deps = toolGetDependencies(ctx, { filePath: "src/config.ts" });
    expectNoSecret(JSON.stringify(deps), "toolGetDependencies (old snapshot)");
  });

  it("file reading → signature: reader and indexer use one content detector", async () => {
    // An assigned API key long enough to count: the reader always refused it; the
    // indexer used a narrower detector and indexed it (with the value in a signature).
    const value = "Zr8Kq2Mt7Lw4Xc9Vb3Nj6Ms";
    fs.writeFileSync(path.join(root, "src", "svc.ts"), `export const apiKey = "${value}";\n`);
    const index = await indexProject(registerProject(root), { forceRebuild: true });
    expect(Object.keys(index.files)).not.toContain("src/svc.ts");
    expect(fs.readFileSync(getProjectIndexPath(index.meta.id), "utf-8")).not.toContain(value);
    const forged = {
      ...index,
      files: {
        ...index.files,
        "src/svc.ts": { ...index.files["src/config.ts"], relativePath: "src/svc.ts" },
      },
    };
    expect(readIndexedSource(forged, "src/svc.ts").status).toBe("untrusted");
  });
});
