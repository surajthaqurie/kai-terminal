import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as check from "../../scripts/release/check-release-config.mjs";
import type { ReleaseFacts } from "../../scripts/release/check-release-config.mjs";
import { CATEGORIES } from "../../scripts/release/signing-preflight.mjs";

/**
 * scripts/release/check-release-config.mjs (`npm run release:check`): the check run before a
 * release tag is pushed. The GitHub answers are facts passed in, so no test touches the network.
 */
const repo = resolve(__dirname, "../..");
const workflow = readFileSync(resolve(repo, ".github/workflows/release.yml"), "utf8");

type Facts = Record<string, unknown>;
const evaluate = (facts: Facts) => check.evaluateRelease(facts as unknown as ReleaseFacts);

/** A repository ready to release v1.2.3 while no platform certificate exists. */
function ready(overrides: Facts = {}): Facts {
  return {
    tag: "v1.2.3",
    packageVersion: "1.2.3",
    allowUnsigned: true,
    release: "none",
    environment: { reviewers: 1, deploymentPolicy: true },
    secrets: {
      environment: ["UPDATE_SIGNING_KEY"],
      repository: ["KAI_BOT_PRIVATE_KEY"],
      organization: [],
    },
    variables: { KAI_AZURE_CLIENT_ID: "client", KAI_BOT_CLIENT_ID: "Iv1.bot" },
    commit: {
      sha: "a".repeat(40),
      defaultBranch: "main",
      onDefaultBranch: true,
      ci: { status: "completed", conclusion: "success", url: "https://ci/1" },
    },
    ...overrides,
  };
}

describe("release:check (check-release-config.mjs)", () => {
  it("passes a repository ready for a tag, with unsigned platforms only as warnings", () => {
    const r = evaluate(ready());
    expect(r.errors).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.warnings.filter((w) => w.includes("UNSIGNED"))).toHaveLength(3);
    expect(r.signing.categories.find((c) => c.id === "updater")?.state).toBe("complete");
  });

  it("the v0.2.4 failure: no UPDATE_SIGNING_KEY is an error before the tag is pushed", () => {
    const r = evaluate(ready({ secrets: { environment: [], repository: [], organization: [] } }));
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("In-app updater signing");
    expect(r.errors.join("\n")).toContain("UPDATE_SIGNING_KEY");
  });

  it("uses the preflight's own rules: a partly configured platform fails, also when unsigned is allowed", () => {
    const r = evaluate(
      ready({
        secrets: {
          environment: ["UPDATE_SIGNING_KEY", "APPLE_CERTIFICATE"],
          repository: [],
          organization: [],
        },
      })
    );
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/macOS Developer ID signing: only partly configured/);
  });

  it("follows release.yml's unsigned switch: off, every platform is required", () => {
    const r = evaluate(ready({ allowUnsigned: false }));
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("Windows Authenticode signing");
    expect(r.errors.join("\n")).toContain("macOS notarization");
  });

  it("reads the unsigned switch from release.yml as a tag build sees it", () => {
    expect(check.tagAllowsUnsigned(workflow)).toBe(true);
    expect(
      check.tagAllowsUnsigned(
        "env:\n  KAI_ALLOW_UNSIGNED_INSTALLERS: ${{ inputs.require_signing && '0' || '1' }}\n"
      )
    ).toBe(true);
    expect(check.tagAllowsUnsigned('env:\n  KAI_ALLOW_UNSIGNED_INSTALLERS: "0"\n')).toBe(false);
    expect(check.tagAllowsUnsigned('env:\n  KAI_ALLOW_UNSIGNED_INSTALLERS: "1"\n')).toBe(true);
    expect(check.tagAllowsUnsigned("env:\n  OTHER: 1\n")).toBe(false);
  });

  it("counts repository and organization secrets (a job in the environment gets them) but says to move them", () => {
    const r = evaluate(
      ready({
        secrets: { environment: [], repository: ["UPDATE_SIGNING_KEY"], organization: [] },
      })
    );
    expect(r.ok).toBe(true);
    expect(r.warnings.join("\n")).toMatch(
      /UPDATE_SIGNING_KEY is a repository or organization secret/
    );
  });

  it("knows every secret the preflight knows: a new category is checked without changing this script", () => {
    const r = evaluate(
      ready({
        allowUnsigned: false,
        secrets: { environment: [], repository: [], organization: [] },
      })
    );
    const text = r.errors.join("\n");
    for (const category of CATEGORIES as { label: string }[])
      expect(text).toContain(category.label);
  });

  it("refuses a tag that does not match package.json, is not a release tag, or is published", () => {
    expect(evaluate(ready({ tag: "v1.2.4" })).errors.join("\n")).toContain(
      "does not match package.json's version 1.2.3"
    );
    expect(evaluate(ready({ tag: "1.2.3" })).errors.join("\n")).toContain("is not a release tag");
    expect(evaluate(ready({ release: "published" })).errors.join("\n")).toContain(
      "already has a published GitHub release"
    );
    expect(evaluate(ready({ release: "draft" })).ok).toBe(true);
    expect(evaluate(ready({ tag: "v1.2.3-rc.1", packageVersion: "1.2.3-rc.1" })).ok).toBe(true);
  });

  it("checks the release environment and its protection rules", () => {
    expect(evaluate(ready({ environment: null })).errors.join("\n")).toContain(
      'the "release" environment does not exist'
    );
    const open = evaluate(ready({ environment: { reviewers: 0, deploymentPolicy: false } }));
    expect(open.ok).toBe(true);
    expect(open.warnings.join("\n")).toContain("no required reviewers");
    expect(open.warnings.join("\n")).toContain("admits every branch and tag");
  });

  it("mirrors the release gate: the commit must be on the default branch with a green CI run", () => {
    const commit = (c: Facts) => ({ commit: { ...(ready().commit as Facts), ...c } });
    expect(evaluate(ready(commit({ onDefaultBranch: null }))).errors.join("\n")).toContain(
      "is not on GitHub"
    );
    expect(evaluate(ready(commit({ onDefaultBranch: false }))).errors.join("\n")).toContain(
      "is not on main"
    );
    expect(evaluate(ready(commit({ ci: null }))).errors.join("\n")).toContain("no CI run");
    const failed = commit({ ci: { status: "completed", conclusion: "failure", url: "u" } });
    expect(evaluate(ready(failed)).errors.join("\n")).toContain('ended "failure"');
    // Still running: the gate waits for it, so only a warning.
    const running = evaluate(ready(commit({ ci: { status: "in_progress", url: "u" } })));
    expect(running.ok).toBe(true);
    expect(running.warnings.join("\n")).toContain("CI is still running");
    // --config-only (repoint-tag.sh): no commit facts, no commit checks.
    expect(evaluate(ready({ commit: undefined })).ok).toBe(true);
  });

  it("warns about settings other workflows need, without failing the release", () => {
    const r = evaluate(
      ready({
        variables: {},
        secrets: { environment: ["UPDATE_SIGNING_KEY"], repository: [], organization: [] },
      })
    );
    expect(r.ok).toBe(true);
    const text = r.warnings.join("\n");
    expect(text).toContain("KAI_BOT_CLIENT_ID");
    expect(text).toContain("KAI_BOT_PRIVATE_KEY");
    expect(text).toContain("KAI_AZURE_CLIENT_ID");
    // ... unless the release build itself is told to require the sign-in app.
    const strict = evaluate(ready({ variables: { KAI_REQUIRE_SIGNIN_APP: "1" } }));
    expect(strict.errors.join("\n")).toContain("KAI_AZURE_CLIENT_ID");
  });

  it("finds a token without printing it, and says so when there is none", () => {
    expect(check.findToken({ GH_TOKEN: " t0ken " })).toEqual({
      token: "t0ken",
      source: "GH_TOKEN",
    });
    expect(check.findToken({ GITHUB_TOKEN: "t1" })).toEqual({
      token: "t1",
      source: "GITHUB_TOKEN",
    });
    // With no token at all, the script stops with exit code 2 before any request.
    const r = spawnSync(
      process.execPath,
      [
        resolve(repo, "scripts/release/check-release-config.mjs"),
        "v1.2.3",
        "--repo",
        "o/r",
        "--config-only",
      ],
      {
        encoding: "utf8",
        env: {
          PATH: "",
          GH_TOKEN: "",
          GITHUB_TOKEN: "",
          GIT_TERMINAL_PROMPT: "0",
          SYSTEMROOT: process.env.SYSTEMROOT ?? "",
        },
      }
    );
    expect(r.status, r.stdout + r.stderr).toBe(2);
    expect(r.stderr).toContain("No GitHub token");
  });

  it("is wired up: npm run release:check, and release.yml says to run it before tagging", () => {
    const pkg = JSON.parse(readFileSync(resolve(repo, "package.json"), "utf8"));
    expect(pkg.scripts["release:check"]).toBe("node scripts/release/check-release-config.mjs");
    expect(workflow).toContain("npm run release:check");
  });
});
