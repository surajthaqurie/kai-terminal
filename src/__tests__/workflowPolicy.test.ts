import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Policy every GitHub Actions workflow must keep (CI2-04, CI2-08, CI2-09, CI2-10; Phase 3).
 * GitHub runs these files, so this reads them as text, split into jobs (like
 * releaseWorkflow.test.ts). A YAML file that parses is not a working workflow: this only stops
 * the rules below from being undone by an edit; whether a job really passes is CI's own result.
 */
const dir = path.resolve(__dirname, "../../.github/workflows");
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".yml"));
const read = (file: string) => fs.readFileSync(path.join(dir, file), "utf8").replace(/\r\n/g, "\n");

/** The text of each job under `jobs:`, keyed by job id. */
function jobsOf(text: string): Record<string, string> {
  const body = text.slice(text.indexOf("\njobs:\n") + "\njobs:\n".length);
  const out: Record<string, string> = {};
  for (const part of body.split(/\n(?= {2}[a-z][a-z0-9_-]*:\n)/)) {
    const m = /^\s*([a-z][a-z0-9_-]*):\n/.exec(part);
    if (m) out[m[1]] = part;
  }
  return out;
}

/** `key: value` lines of a `permissions:` block indented by `indent`, or null without one. */
function permissionsBlock(text: string, indent: string): string[] | null {
  const m = new RegExp(`\\n${indent}permissions:\\n((?:${indent} {2}[^\\n]*\\n)+)`).exec(
    `\n${text}`
  );
  if (!m) return null;
  return m[1]
    .split("\n")
    .map((l) => l.replace(/#.*/, "").trim())
    .filter(Boolean);
}

/** Every write grant that is allowed, as `file/job: permission`. Anything else fails. */
const ALLOWED_WRITES = new Set([
  // Creates the GitHub release and signs provenance for its files (release.yml, tags only).
  "release.yml/publish: contents: write",
  "release.yml/publish: id-token: write",
  "release.yml/publish: attestations: write",
  // npm trusted publishing: exchanges the job's OIDC token for a one-off publish credential.
  "release.yml/npm-publish: id-token: write",
]);

/**
 * Secrets that sign releases (Windows, macOS, the updater key). D3: they live in the protected
 * `release` environment, so every job that reads one must run in it.
 */
const SIGNING_SECRET =
  /secrets\.(WINDOWS_[A-Z_]+|AZURE_SIGNING_[A-Z_]+|APPLE_[A-Z_]+|UPDATE_SIGNING_KEY)\b/;
/**
 * `environment: release`, or a conditional form that names `release` exactly when the run must
 * sign and no environment (so no secret at all) otherwise.
 */
const RELEASE_ENVIRONMENT =
  /\n {4}environment: (release|\$\{\{ [^\n]*(require_signing|startsWith\(github\.ref, 'refs\/tags\/v'\))[^\n]* && 'release' \|\| '' \}\})\n/;

describe("workflow policy", () => {
  it("there are workflows to check", () => {
    expect(files).toEqual(
      expect.arrayContaining(["ci.yml", "release.yml", "bundled-node.yml", "perf.yml"])
    );
  });

  for (const file of files) {
    const text = read(file);
    const jobs = jobsOf(text);

    it(`${file}: the workflow token is read-only by default`, () => {
      expect(permissionsBlock(text, "")).toEqual(["contents: read"]);
    });

    it(`${file}: write access only where the allow-list says, with a reason`, () => {
      for (const [id, job] of Object.entries(jobs)) {
        for (const grant of permissionsBlock(job, " {4}") ?? []) {
          if (/:\s*write$/.test(grant)) {
            expect(ALLOWED_WRITES.has(`${file}/${id}: ${grant}`), `${file}/${id}: ${grant}`).toBe(
              true
            );
          }
        }
      }
    });

    it(`${file}: every job that reads a signing secret runs in the protected release environment (D3)`, () => {
      for (const [id, job] of Object.entries(jobs)) {
        if (SIGNING_SECRET.test(job)) {
          expect(job, `${file}/${id} reads a signing secret`).toMatch(RELEASE_ENVIRONMENT);
        }
      }
    });

    it(`${file}: only jobs in the release environment may mint OIDC tokens`, () => {
      for (const [id, job] of Object.entries(jobs)) {
        if ((permissionsBlock(job, " {4}") ?? []).includes("id-token: write")) {
          expect(job, `${file}/${id}`).toMatch(/\n {4}environment: release\n/);
        }
      }
    });

    it(`${file}: every job has a timeout`, () => {
      expect(Object.keys(jobs).length).toBeGreaterThan(0);
      for (const [id, job] of Object.entries(jobs)) {
        expect(job, `${file}/${id}`).toMatch(/\n {4}timeout-minutes: \d+/);
      }
    });

    it(`${file}: cargo builds and tests the committed Cargo.lock (--locked)`, () => {
      const commands = text
        .split("\n")
        .filter((l) => /\bcargo (test|clippy|build|run|install)\b/.test(l) && !/^\s*#/.test(l));
      for (const line of commands) expect(line, `${file}: ${line.trim()}`).toMatch(/--locked/);
      // tauri build forwards arguments after `--` to cargo.
      for (const line of text.split("\n").filter((l) => /tauri build|args: --bundles/.test(l))) {
        expect(line, `${file}: ${line.trim()}`).toMatch(/-- --locked/);
      }
    });

    it(`${file}: every installed tool is pinned to a version`, () => {
      for (const m of text.matchAll(
        /uses: taiki-e\/install-action@[0-9a-f]{40}[^\n]*\n\s+with:\n\s+tool: ([^\n]+)/g
      )) {
        for (const tool of m[1].split(","))
          expect(tool.trim(), `${file}: ${tool}`).toMatch(/^[a-z0-9-]+@\d+\.\d+\.\d+$/);
      }
      for (const m of text.matchAll(/cargo install ([^\n]+)/g)) {
        expect(m[1], `${file}: cargo install ${m[1]}`).toMatch(/--version \d+\.\d+\.\d+/);
      }
    });

    it(`${file}: no leftover TAURI_* signing variables (the updater uses its own key, Phase 2)`, () => {
      expect(text).not.toMatch(/\bTAURI_[A-Z_]+/);
    });

    it(`${file}: a step that selects ignored tests by name proves one really ran`, () => {
      // `cargo test -- --ignored --exact <name>` reports success when the name matches nothing.
      const steps = text.split(/\n(?=\s+- name: )/);
      for (const step of steps.filter((s) => s.includes("--ignored --exact"))) {
        expect(step).toMatch(/grep -q "test result: ok\. 1 passed"/);
      }
    });
  }
});

describe("ci.yml", () => {
  const text = read("ci.yml");
  const jobs = jobsOf(text);

  it("never sees a signing secret (pull requests run without them)", () => {
    expect(text).not.toMatch(SIGNING_SECRET);
    expect(text).not.toMatch(/\n {4}environment:/);
  });

  it("the Windows end-to-end job is blocking (CI2-04)", () => {
    expect(jobs.e2e).not.toMatch(/continue-on-error/);
    expect(jobs.e2e).toMatch(/os: windows-latest/);
    expect(jobs.e2e).toMatch(/os: ubuntu-22\.04/);
  });

  it("environment-gated tests are mandatory where the runner provides them (CI2-06)", () => {
    const job = jobs["matrix-test-and-build"];
    expect(job).toMatch(/KAI_TEST_REQUIRE: \$\{\{ matrix\.test-require \}\}/);
    const requires = [...job.matchAll(/\n\s+test-require: ([^\n]+)/g)].map((m) => m[1]);
    expect(requires.length).toBe(6);
    for (const r of requires) expect(r).toMatch(/\bgit\b/);
    expect(job).toMatch(
      /--ignored --exact git::tests::test_repo_cannot_hijack_trusted_lfs_process_filter/
    );
    expect(job).toMatch(/--ignored --exact verifies_the_openssl_signed_release_files/);
    // D7: the N-1 -> N update, end to end on a locally signed fixture release (Linux).
    expect(job).toMatch(/--ignored --exact updates_n_minus_1_to_n_from_a_signed_local_release/);
    expect(job).toMatch(/KAI_TEST_UPDATE_FIXTURE_DIR="\$work\/release"/);
    expect(job).toMatch(/grep -q "test result: ok\. 1 passed" updater-e2e\.log/);
    expect(job).toMatch(
      /check-test-run\.mjs test-results\/windows-job\.json --no-list-check --forbid-skips/
    );
    expect(jobs.wsl).toMatch(/--ignored --exact test_16_wsl_shell_round_trip/);
    expect(jobs.wsl).not.toMatch(/KAI_TEST_WSL/);
  });

  it("runs cargo-deny and cargo-audit with pinned versions, the IPC contract and the website build (CI2-10)", () => {
    expect(jobs["dependency-security"]).toMatch(/tool: cargo-audit@0\.23\.0,cargo-deny@0\.22\.0/);
    expect(jobs["dependency-security"]).toMatch(
      /cargo deny --manifest-path src-tauri\/Cargo\.toml --locked check/
    );
    expect(jobs.lint).toMatch(/node scripts\/ipc-contract\.mjs/);
    expect(jobs.lint).toMatch(/npm run format:check/);
    expect(jobs.website).toMatch(/npm run build:website/);
  });
});

describe("release.yml", () => {
  const jobs = jobsOf(read("release.yml"));

  it("publishes only after the updater interop check with the real key passed (CI2-06)", () => {
    expect(jobs.publish).toMatch(/needs: \[[^\]]*\bupdater-interop\b[^\]]*\]/);
    const interop = jobs["updater-interop"];
    expect(permissionsBlock(interop, " {4}")).toEqual(["contents: read"]);
    expect(interop).toMatch(/UPDATE_SIGNING_KEY: \$\{\{ secrets\.UPDATE_SIGNING_KEY \}\}/);
    // The key is in the environment of exactly one step, after the test binary is built.
    expect(interop.match(/secrets\.UPDATE_SIGNING_KEY/g)).toHaveLength(1);
    expect(interop.indexOf("--no-run")).toBeLessThan(interop.indexOf("secrets.UPDATE_SIGNING_KEY"));
    expect(interop).not.toMatch(/KAI_TEST_SIGNED_RELEASE_PUBLIC_KEY_FILE/); // the compiled-in key
  });

  it("pins cargo-cyclonedx", () => {
    expect(jobs.gate).toMatch(/tool: cargo-cyclonedx@0\.5\.10/);
  });
});

describe("bundled-node.yml (CI2-08)", () => {
  const text = read("bundled-node.yml");

  it("opens its pull request with a short-lived App token, never GITHUB_TOKEN", () => {
    expect(text).not.toMatch(/secrets\.GITHUB_TOKEN|github\.token/);
    expect(text).toMatch(/uses: actions\/create-github-app-token@[0-9a-f]{40}/);
    expect(text).toMatch(/permission-contents: write/);
    expect(text).toMatch(/permission-pull-requests: write/);
    expect(text).toMatch(/GH_TOKEN: \$\{\{ steps\.app-token\.outputs\.token \}\}/);
    expect(text).toMatch(/private-key: \$\{\{ secrets\.KAI_BOT_PRIVATE_KEY \}\}/);
  });

  it("keeps no credentials in the checkout and cannot trigger itself", () => {
    expect(text).toMatch(/persist-credentials: false/);
    const on = text.slice(text.indexOf("\non:\n"), text.indexOf("\npermissions:"));
    expect(on).not.toMatch(/\n {2}(push|pull_request|pull_request_target|workflow_run):/);
  });

  it("fails with a clear message when the App is not configured", () => {
    expect(text).toMatch(/Check the bot is configured/);
    expect(text).toMatch(/KAI_BOT_CLIENT_ID/);
  });
});
