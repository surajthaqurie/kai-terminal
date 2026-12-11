import { describe, expect, it } from "vitest";
import {
  REDACTED,
  isSensitiveContent,
  redactSecrets,
  redactSecretsDetailed,
} from "../core/securityPolicy";
import { FAKE } from "./helpers/fakeSecrets";
import { perfTest, recordPerf } from "./helpers/testTiers";

/**
 * S1: every text that leaves through MCP or the CLI (read ranges, snippets, excerpts, rule
 * files) is redacted, not only signatures. These are the redactor's own tests: one per
 * secret shape, the placeholders and ordinary code it must keep, line structure, and
 * linear time on adversarial input. The end-to-end MCP tests are in secretRedactionMcp.
 *
 * Every secret is synthetic and assembled at runtime (helpers/fakeSecrets).
 */

const PK_BEGIN = "-----" + "BEGIN RSA PRIVATE KEY-----";
const PK_END = "-----" + "END RSA PRIVATE KEY-----";

/** Redacts `secret` out of `text` (read as `path`), keeping `kept` and the line count. */
function expectRedacted(text: string, secret: string, opts: { path?: string; kept?: string } = {}) {
  const r = redactSecretsDetailed(text, { path: opts.path });
  expect(r.text, text).not.toContain(secret);
  expect(r.text, text).toContain(REDACTED);
  expect(r.redactions, text).toBeGreaterThan(0);
  expect(r.text.split("\n").length, text).toBe(text.split("\n").length);
  if (opts.kept !== undefined) expect(r.text, text).toContain(opts.kept);
  return r;
}

describe("redaction: one test per secret shape", () => {
  it("password-like assignments, quoted, in code", () => {
    expectRedacted(`password = "${FAKE.password}"`, FAKE.password, { kept: "password = " });
    expectRedacted(`const config = { password: "${FAKE.password}" };`, FAKE.password, {
      kept: "const config = { password:",
    });
    expectRedacted(`  password: "${FAKE.password}",`, FAKE.password, { path: "src/x.ts" });
  });

  it("unquoted `DB_PASSWORD=...` in env, shell, Dockerfile and documentation text", () => {
    for (const p of ["deploy/run.sh", "Dockerfile", "README.md", "src/notes.ts", undefined]) {
      expectRedacted(`DB_PASSWORD=${FAKE.dbPass}`, FAKE.dbPass, { path: p, kept: "DB_PASSWORD=" });
      expectRedacted(`export DB_PASSWORD=${FAKE.dbPass}`, FAKE.dbPass, { path: p });
    }
    expectRedacted(`docker run -e DB_PASSWORD=${FAKE.dbPass} app`, FAKE.dbPass, {
      path: "README.md",
      kept: " app",
    });
    expectRedacted(`ENV API_TOKEN=${FAKE.apiValue}`, FAKE.apiValue, { path: "Dockerfile" });
  });

  it("URLs with credentials, `scheme://user:pw@host` and `scheme://:pw@host`", () => {
    expectRedacted(`url: postgres://app:${FAKE.dbPass}@db:5432/app`, FAKE.dbPass, {
      path: "a.yaml",
      kept: "@db:5432/app",
    });
    expectRedacted(`connect("redis://:${FAKE.dbPass}@cache:6379")`, FAKE.dbPass, {
      kept: "redis://:<redacted>@cache:6379",
    });
    expectRedacted(`amqp://user:${FAKE.password}@mq/vhost`, FAKE.password);
  });

  it("connection strings: `Password=...;`, Azure `AccountKey=`, `SharedAccessKey=`", () => {
    expectRedacted(`"Server=db;User Id=sa;Password=${FAKE.dbPass};"`, FAKE.dbPass, {
      kept: "Server=db;User Id=sa;Password=<redacted>;",
    });
    expectRedacted(
      `DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=${FAKE.azureKey};EndpointSuffix=core.windows.net`,
      FAKE.azureKey,
      { kept: ";EndpointSuffix=core.windows.net" }
    );
    expectRedacted(
      `Endpoint=sb://ns.servicebus.windows.net/;SharedAccessKeyName=root;SharedAccessKey=${FAKE.azureKey}`,
      FAKE.azureKey,
      { kept: "SharedAccessKeyName=root" }
    );
  });

  it("JWTs anywhere", () => {
    expectRedacted(`const t = ${FAKE.jwt};`, FAKE.jwt.split(".")[1]);
    expectRedacted(`see ${FAKE.jwt}.`, FAKE.jwt.split(".")[2], { kept: "see " });
  });

  it("`Authorization: Bearer <token>` and other schemes", () => {
    expectRedacted(`Authorization: Bearer ${FAKE.apiValue}${FAKE.apiValue}`, FAKE.apiValue, {
      kept: "Authorization: Bearer ",
    });
    expectRedacted(`curl -H "Authorization: Basic ${FAKE.basicAuth}" x`, FAKE.basicAuth);
  });

  it("unquoted YAML / INI / .properties values of secret-named keys", () => {
    expectRedacted(`api_key: ${FAKE.apiValue}`, FAKE.apiValue, { path: "config/app.yaml" });
    expectRedacted(`  password = ${FAKE.password}  ; prod`, FAKE.password, {
      path: "db.ini",
      kept: "; prod",
    });
    expectRedacted(`db.password=${FAKE.dbPass}`, FAKE.dbPass, { path: "app.properties" });
    expectRedacted(`spring.datasource.password: ${FAKE.dbPass} # set by ops`, FAKE.dbPass, {
      path: "application.yml",
      kept: "# set by ops",
    });
    // In code, an unquoted value that cannot be an expression or a type still goes.
    expectRedacted(`password: ${FAKE.password}`, FAKE.password, { path: "src/app.ts" });
  });

  it("`client_secret` in YAML, JSON and code", () => {
    expectRedacted(`client_secret: ${FAKE.apiValue}`, FAKE.apiValue, { path: "oauth.yaml" });
    expectRedacted(`{ "client_secret": "${FAKE.apiValue}" }`, FAKE.apiValue);
    expectRedacted(`clientSecret = '${FAKE.apiValue}'`, FAKE.apiValue);
  });

  it("Hugging Face `hf_` tokens", () => {
    expectRedacted(`HF_HOME=/data; login("${FAKE.huggingface}")`, FAKE.huggingface, {
      kept: "HF_HOME=/data",
    });
  });

  it("Slack and Discord webhook URLs", () => {
    const slack = `https://hooks.slack.com/services/${FAKE.slackWebhookPath}`;
    expectRedacted(`notify(${JSON.stringify(slack)})`, FAKE.slackWebhookPath, {
      kept: "https://hooks.slack.com/services/<redacted>",
    });
    const discord = `https://discord.com/api/webhooks/987165432/${FAKE.apiValue}`;
    expectRedacted(`hook = ${discord}`, FAKE.apiValue);
  });

  it("Stripe test and restricted keys, SendGrid keys, SAS signatures", () => {
    expectRedacted(`stripe(${FAKE.stripeTest})`, FAKE.stripeTest);
    expectRedacted(`stripe(${FAKE.stripeRestricted})`, FAKE.stripeRestricted);
    expectRedacted(`sg.setApiKey(${FAKE.sendgrid})`, FAKE.sendgrid.split(".")[2]);
    expectRedacted(
      `https://acct.blob.core.windows.net/c/f?sv=2022-11-02&sig=${FAKE.azureKey}&se=2030`,
      FAKE.azureKey,
      { kept: "&se=2030" }
    );
  });

  it("private keys: block bodies (line count kept) and key-named values", () => {
    const text = `const KEY_PEM = \`${PK_BEGIN}\n${FAKE.keyBody}\n${PK_END}\`;\nexport {};`;
    const r = expectRedacted(text, "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw", { kept: PK_END });
    expect(r.text.split("\n")[3]).toBe(`${PK_END}\`;`);
    expect(r.lines).toEqual([1, 2, 3]);
    expectRedacted(`private_key: ${FAKE.keyBody.split("\n")[0]}`, "MIIEvQIBADANBgkq", {
      path: "sa.yaml",
    });
    expectRedacted(`<privateKey>${FAKE.keyBody.split("\n")[0]}</privateKey>`, "MIIEvQIB", {
      path: "app.config",
    });
  });

  it("XML elements named for a secret", () => {
    expectRedacted(`  <password>${FAKE.dbPass}</password>`, FAKE.dbPass, {
      path: "settings.xml",
      kept: "<password><redacted></password>",
    });
  });
});

describe("redaction: what stays", () => {
  it("keeps obvious placeholders and templates", () => {
    for (const [text, p] of [
      ["api_key: <your-api-key>", "a.yaml"],
      ["password: ${DB_PASSWORD}", "a.yaml"],
      ["DB_PASSWORD=$DB_PASSWORD", "run.sh"],
      ["AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE", "run.sh"],
      ["token: example-token-value", "a.yaml"],
      [`webhook: https://hooks.slack.com/services/T00000000/B00000000/${"X".repeat(24)}`, "a.yaml"],
      [`stripe(sk_test_${"x".repeat(24)})`, "a.ts"],
      ["postgres://user:${DB_PASS}@localhost/db", "a.ts"],
      ['password: "<redacted>"', "a.yaml"],
    ] as const) {
      expect(redactSecrets(text, { path: p }), text).toBe(text);
    }
  });

  it("keeps settings, types and expressions that sit under secret-sounding names", () => {
    for (const [text, p] of [
      ["permissions:\n  id-token: write\n  contents: read", ".github/workflows/ci.yml"],
      ["max_tokens: 4096\nsecrets: inherit\ntoken: ${{ secrets.GH_TOKEN }}", "ci.yml"],
      ["password: string;\ntoken?: Token;\nsecret: Option<String>,", "src/types.ts"],
      ["password = get_password()\nPASSWORD = os.environ['PW']", "app.py"],
      ["password: str\napi_key: Optional[str] = None", "models.py"],
      ["- password: the user's password, never logged", "docs/api.md"],
      ["const token = await getToken();", "src/a.ts"],
    ] as const) {
      expect(redactSecrets(text, { path: p }), text).toBe(text);
    }
  });

  it("is idempotent and reports nothing on text without secrets", () => {
    const once = redactSecrets(`DB_PASSWORD=${FAKE.dbPass}\nurl = "https://u:${FAKE.dbPass}@h"`);
    expect(redactSecrets(once)).toBe(once);
    expect(redactSecretsDetailed("export const a = 1;\n")).toEqual({
      text: "export const a = 1;\n",
      redactions: 0,
      lines: [],
    });
  });

  it("does not widen the file-level detector: config with redactable values is still served", () => {
    const yaml = `db:\n  password: ${FAKE.dbPass}\n  url: postgres://app:${FAKE.dbPass}@db/app\n`;
    expect(isSensitiveContent(yaml)).toBe(false);
    expect(redactSecrets(yaml, { path: "config.yaml" })).not.toContain(FAKE.dbPass);
  });
});

describe("redaction: line structure", () => {
  it("keeps every line and reports the lines it changed", () => {
    const text = [
      "line one", // 1
      `const A = { secret: \`${FAKE.password}`, // 2: a template literal over two lines
      `${FAKE.password}\` };`, // 3
      "line four", // 4
      `DB_PASSWORD=${FAKE.dbPass}`, // 5
      "", // 6
    ].join("\n");
    const r = redactSecretsDetailed(text, { path: "src/x.ts" });
    const out = r.text.split("\n");
    expect(out.length).toBe(6);
    expect(out[0]).toBe("line one");
    expect(out[3]).toBe("line four");
    expect(out[4]).toBe("DB_PASSWORD=<redacted>");
    expect(r.text).not.toContain(FAKE.password);
    expect(r.lines).toEqual([2, 3, 5]);
    expect(r.redactions).toBe(2);
  });

  it("keeps CRLF line endings", () => {
    const r = redactSecrets(`a: 1\r\npassword: ${FAKE.dbPass}\r\nb: 2\r\n`, { path: "a.yaml" });
    expect(r).toBe("a: 1\r\npassword: <redacted>\r\nb: 2\r\n");
  });
});

/** 512 KB inputs that made the old regular expressions run for minutes (one ran > 300 s). */
const N = 512 * 1024;
const ADVERSARIAL: Record<string, string> = {
  "sk- run": "sk-".repeat(N / 3),
  "eyJ- run": "eyJ-".repeat(N / 4),
  "letters then ://": "ab".repeat(N / 2) + "://",
  "url fragments": "a://b:c".repeat(N / 7),
  "assigned literals": 'password="a" '.repeat(N / 13),
  "type annotations": 'a: b: c: d = "x" '.repeat(N / 17),
  "delimiter then spaces": ";" + " ".repeat(N) + "x",
  "AKIA run": "AKIA".repeat(N / 4),
  "Bearer run": "Bearer ".repeat(N / 7),
  "xml opens": "<password>".repeat(N / 10),
  "env names": "A=B ".repeat(N / 4),
  "key headers": ("-----" + "BEGIN PRIVATE KEY-----").repeat(N / 27),
  "unclosed template": "`".repeat(N),
  "placeholder tokens": "xoxb-xxxxxxxxxxxx ".repeat(N / 18),
};

describe("redaction: linear time on adversarial 512 KB lines", () => {
  // No wall-clock assertion here (that is the perf tier below); a super-linear pattern
  // simply does not finish within the generous test timeout.
  it("finishes every adversarial input and keeps it one line", () => {
    for (const [name, text] of Object.entries(ADVERSARIAL)) {
      for (const p of ["a.yaml", "a.ts"]) {
        const out = redactSecrets(text, { path: p });
        expect(out.includes("\n"), name).toBe(false);
      }
      expect(typeof isSensitiveContent(text), name).toBe("boolean");
    }
  }, 120_000);

  perfTest(
    "redaction of each adversarial 512 KB input stays under 1.5 s",
    () => {
      for (const [name, text] of Object.entries(ADVERSARIAL)) {
        const t0 = performance.now();
        redactSecrets(text, { path: "a.yaml" });
        redactSecrets(text, { path: "a.ts" });
        isSensitiveContent(text);
        const ms = performance.now() - t0;
        expect(recordPerf(`redact adversarial: ${name}`, ms, "ms", 1500)).toBeLessThan(1500);
      }
    },
    120_000
  );
});
