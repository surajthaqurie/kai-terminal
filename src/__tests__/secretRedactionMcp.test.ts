import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isSensitiveContent } from "../core/securityPolicy";
import { FAKE } from "./helpers/fakeSecrets";
import { callTool } from "./helpers/mcpCall";

/**
 * S1 end to end: file text that leaves through the MCP tools is redacted. The audit's
 * live proof was `kai_read_range` on `src/__tests__/helpers/fakeSecrets.ts`, which returned
 * `password: "Tr0ub4dor&3-horse"` verbatim; that very file is copied into the fixture.
 * Before the fix, readIndexedSource returned raw lines and only signatures were redacted,
 * so every assertion on `source`, `snippet` and the context text below failed.
 */

let home = "";
let root = "";
const savedHome = process.env.KAI_HOME;

function write(rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

const DB_TS = [
  "export function connectDb(): string {", // 1
  `  const password = "${FAKE.password}";`, // 2
  `  const url = "postgres://app:${FAKE.dbPass}@db:5432/app";`, // 3
  "  return url + password;", // 4
  "}", // 5
  `export const API_TOKEN = "${FAKE.apiValue}";`, // 6
  "",
].join("\n");

const APP_YAML = [
  "service: billing", // 1
  `api_key: ${FAKE.apiValue}`, // 2
  `hub: ${FAKE.huggingface}`, // 3
  `webhook: https://hooks.slack.com/services/${FAKE.slackWebhookPath}`, // 4
  "replicas: 3", // 5
  "",
].join("\n");

const SECRETS = [
  FAKE.password,
  FAKE.dbPass,
  FAKE.apiValue,
  FAKE.huggingface,
  FAKE.slackWebhookPath,
  FAKE.stripeTest,
];

function expectNoSecret(text: string): void {
  for (const s of SECRETS) expect(text, s).not.toContain(s);
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kai-redact-home-"));
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kai-redact-proj-")));
  process.env.KAI_HOME = home;
  write("src/db.ts", DB_TS);
  write(
    "src/billing.ts",
    [
      'import { connectDb } from "./db";',
      "",
      "export function chargeCustomer(amount: number): string {",
      `  const stripeKey = "${FAKE.stripeTest}";`,
      "  return connectDb() + stripeKey + amount;",
      "}",
      "",
    ].join("\n")
  );
  write("config/app.yaml", APP_YAML);
  write("AGENTS.md", `# Agents\n\nLocal database: DB_PASSWORD=${FAKE.dbPass}\nRun npm test.\n`);
  // The repository's own fake-secret helper, as the audit read it.
  fs.copyFileSync(
    path.join(__dirname, "helpers", "fakeSecrets.ts"),
    path.join(root, "src", "fakeSecrets.ts")
  );
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.KAI_HOME;
  else process.env.KAI_HOME = savedHome;
  for (const d of [home, root]) fs.rmSync(d, { recursive: true, force: true });
});

describe("S1: MCP outputs are redacted", () => {
  it("the fixtures are served, not blocked: the content detector does not flag them", () => {
    for (const rel of ["src/db.ts", "src/billing.ts", "config/app.yaml", "src/fakeSecrets.ts"]) {
      expect(isSensitiveContent(fs.readFileSync(path.join(root, rel), "utf8")), rel).toBe(false);
    }
  });

  it("kai_read_range redacts values, keeps every line and says which lines changed", async () => {
    const r = await callTool(root, "kai_read_range", {
      filePath: "src/db.ts",
      startLine: 1,
      endLine: 6,
    });
    const j = r.json!;
    expect(j.status).toBe("ok");
    expectNoSecret(j.source);
    const lines = (j.source as string).split("\n");
    expect(lines.length).toBe(6);
    expect(j.lineCount).toBe(6);
    expect(j.totalLines).toBe(6);
    expect(lines[0]).toBe("export function connectDb(): string {");
    expect(lines[1]).toBe('  const password = "<redacted>";');
    expect(lines[2]).toBe('  const url = "postgres://app:<redacted>@db:5432/app";');
    expect(lines[3]).toBe("  return url + password;");
    expect(j.redactedLines).toEqual([2, 3, 6]);
    // The hash is still of the bytes on disk, so expectedHash round trips keep working.
    const sha = crypto.createHash("sha256").update(DB_TS).digest("hex");
    expect(j.contentHash).toBe(sha.slice(0, 16));
    const again = await callTool(root, "kai_read_range", {
      filePath: "src/db.ts",
      startLine: 4,
      endLine: 5,
      expectedHash: j.contentHash,
    });
    expect(again.json!.status).toBe("ok");
    expect(again.json!.redactedLines).toBeUndefined();
  });

  it("kai_read_range by symbol, and on configuration files", async () => {
    const bySymbol = await callTool(root, "kai_read_range", { symbol: "connectDb" });
    expect(bySymbol.json!.status).toBe("ok");
    expectNoSecret(bySymbol.json!.source);
    expect(bySymbol.json!.source).toContain("<redacted>");

    const yaml = await callTool(root, "kai_read_range", {
      filePath: "config/app.yaml",
      startLine: 1,
      endLine: 5,
    });
    expect(yaml.json!.status).toBe("ok");
    expectNoSecret(yaml.json!.source);
    expect((yaml.json!.source as string).split("\n")).toEqual([
      "service: billing",
      "api_key: <redacted>",
      "hub: <redacted>",
      "webhook: https://hooks.slack.com/services/<redacted>",
      "replicas: 3",
    ]);
  });

  it("the audit's live proof: fakeSecrets.ts no longer returns the password", async () => {
    const lines = fs.readFileSync(path.join(root, "src", "fakeSecrets.ts"), "utf8").split("\n");
    const at = lines.findIndex((l) => l.includes(FAKE.password)) + 1;
    expect(at).toBeGreaterThan(0);
    const r = await callTool(root, "kai_read_range", {
      filePath: "src/fakeSecrets.ts",
      startLine: at,
      endLine: at + 1,
    });
    expect(r.json!.status).toBe("ok");
    expect(r.json!.source).not.toContain(FAKE.password);
    expect(r.json!.source).not.toContain(FAKE.dbPass);
    expect(r.json!.source).toContain('password: "<redacted>"');
  });

  it("kai_search_code snippets are redacted", async () => {
    const r = await callTool(root, "kai_search_code", { query: "connectDb", includeSource: true });
    const files = r.json!.files as Array<Record<string, any>>;
    const db = files.find((f) => f.relativePath === "src/db.ts");
    expect(db?.snippet).toBeDefined();
    expect(db!.snippet).toContain("<redacted>");
    expect(db!.redactedLines).toEqual(expect.arrayContaining([2, 3]));
    expectNoSecret(r.text);
  });

  it("kai_get_context excerpts and project rules are redacted", async () => {
    const r = await callTool(root, "kai_get_context", {
      task: "fix the connectDb password handling used by chargeCustomer",
    });
    expect(r.text).toContain("connectDb");
    expect(r.text).toContain("<redacted>");
    expect(r.text).toContain("DB_PASSWORD=<redacted>");
    expectNoSecret(r.text);
  });

  it("kai_find_symbol signatures stay redacted", async () => {
    const r = await callTool(root, "kai_find_symbol", { name: "API_TOKEN" });
    expectNoSecret(r.text);
    expect(r.text).toContain("API_TOKEN");
  });
});
