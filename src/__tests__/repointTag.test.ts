import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// A bare `bash` on Windows may be WSL, whose paths and git differ; opt in with
// KAI_TEST_BASH (e.g. Git Bash) there. Linux and macOS always run this.
const BASH = process.env.KAI_TEST_BASH ?? "bash";
const enabled = process.platform !== "win32" || Boolean(process.env.KAI_TEST_BASH);
const SCRIPT = path.resolve(__dirname, "../../scripts/repoint-tag.sh").replace(/\\/g, "/");
const toPosix = (p: string) => p.replace(/\\/g, "/");

let root: string;
let origin: string;
let work: string;
let env: NodeJS.ProcessEnv;
let curlLog: string;
let nodeLog: string;
let fakeBin: string;

/**
 * Stand-in for curl (the script's only network call: GET /repos/<repo>/releases/tags/<tag>).
 * FAKE_CURL_STATUS is the HTTP status it answers ("fail" = no connection), FAKE_CURL_BODY the
 * body; every URL asked for is appended to FAKE_CURL_LOG.
 */
const FAKE_CURL = [
  "#!/bin/sh",
  'out=""; prev=""; url=""',
  'for a; do [ "$prev" = "-o" ] && out="$a"; prev="$a"; url="$a"; done',
  'printf \'%s\\n\' "$url" >> "$FAKE_CURL_LOG"',
  '[ "$FAKE_CURL_STATUS" = "fail" ] && exit 6',
  '[ -n "$out" ] && printf \'%s\' "$FAKE_CURL_BODY" > "$out"',
  "printf '%s' \"$FAKE_CURL_STATUS\"",
  "",
].join("\n");
/**
 * Stand-in for node, whose only use in the script is the release configuration check
 * (scripts/release/check-release-config.mjs, which asks the GitHub API). FAKE_NODE_STATUS is its
 * exit code (0 ready, 1 not ready, 2 could not check); its arguments go to FAKE_NODE_LOG.
 */
const FAKE_NODE = [
  "#!/bin/sh",
  'printf \'%s\\n\' "$*" >> "$FAKE_NODE_LOG"',
  '[ "$FAKE_NODE_STATUS" = "1" ] && echo "x UPDATE_SIGNING_KEY missing (fake check)"',
  'exit "${FAKE_NODE_STATUS:-0}"',
  "",
].join("\n");
const RELEASE = (draft: boolean) => `{"tag_name":"v1.0.0","draft": ${draft},"prerelease":false}`;

function git(args: string[], cwd = work): string {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

/** Runs the script; `--repo owner/kai` is added unless the arguments name a repository. */
function repoint(...args: string[]): { status: number | null; out: string } {
  return repointWith({}, ...args);
}

function repointWith(
  extraEnv: Record<string, string>,
  ...args: string[]
): { status: number | null; out: string } {
  const withRepo =
    args.includes("--repo") || args.includes("--no-repo") ? args : [...args, "--repo", "owner/kai"];
  // Put the stand-in curl first on PATH inside bash (Git for Windows' bash.exe prepends its own
  // directories to whatever PATH it is given, so it cannot be set from here).
  const prelude = 'PATH="$(cd "$1" && pwd):$PATH"; shift; exec bash "$@"';
  const scriptArgs = withRepo.filter((a) => a !== "--no-repo");
  const r = spawnSync(BASH, ["-c", prelude, "repoint", fakeBin, SCRIPT, ...scriptArgs], {
    cwd: work,
    env: { ...env, ...extraEnv },
    encoding: "utf8",
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

const remoteTag = (tag: string) => git(["rev-parse", `refs/tags/${tag}^{}`], origin);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "kai-repoint-"));
  origin = path.join(root, "origin.git");
  work = path.join(root, "work");
  const emptyConfig = path.join(root, "gitconfig");
  fs.writeFileSync(emptyConfig, "");
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL, { mode: 0o755 });
  curlLog = path.join(root, "curl.log");
  fs.writeFileSync(curlLog, "");
  fs.writeFileSync(path.join(bin, "node"), FAKE_NODE, { mode: 0o755 });
  nodeLog = path.join(root, "node.log");
  fs.writeFileSync(nodeLog, "");
  fakeBin = toPosix(bin);
  env = {
    ...process.env,
    FAKE_CURL_LOG: toPosix(curlLog),
    FAKE_CURL_STATUS: "404",
    FAKE_CURL_BODY: '{"message":"Not Found"}',
    FAKE_NODE_LOG: toPosix(nodeLog),
    FAKE_NODE_STATUS: "0",
    GITHUB_TOKEN: "",
    GH_TOKEN: "",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  };
  git(["init", "--bare", "-b", "main", toPosix(origin)], root);
  git(["clone", toPosix(origin), toPosix(work)], root);
  git(["checkout", "-b", "main"]);
  fs.writeFileSync(path.join(work, "tracked.txt"), "one\n");
  git(["add", "tracked.txt"]);
  git(["commit", "-m", "initial"]);
  git(["push", "-u", "origin", "main"]);
  git(["tag", "-a", "v1.0.0", "-m", "release one"]);
  git(["push", "origin", "refs/tags/v1.0.0"]);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe.runIf(enabled)("scripts/repoint-tag.sh", () => {
  it("commits tracked changes only, never untracked files, and moves the tag", () => {
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    fs.writeFileSync(path.join(work, ".mcp.json"), "{}");
    fs.mkdirSync(path.join(work, "graphify-out"));
    fs.writeFileSync(path.join(work, "graphify-out", "graph.json"), "{}");
    const oldTag = remoteTag("v1.0.0");

    const run = repoint("v1.0.0", "--commit-msg", "fix: release", "--yes");

    expect(run.status, run.out).toBe(0);
    const head = git(["rev-parse", "HEAD"]);
    expect(head).not.toBe(oldTag);
    expect(remoteTag("v1.0.0")).toBe(head);
    expect(git(["rev-parse", "refs/heads/main"], origin)).toBe(head);
    const committed = git(["ls-tree", "-r", "--name-only", "HEAD"]).split("\n");
    expect(committed).toEqual(["tracked.txt"]);
    expect(git(["show", "HEAD:tracked.txt"])).toBe("two");
    expect(git(["log", "-1", "--format=%s"])).toBe("fix: release");
    // They are reported, not lost.
    expect(run.out).toContain(".mcp.json");
    expect(fs.existsSync(path.join(work, ".mcp.json"))).toBe(true);
  });

  it("keeps the previous tag annotation", () => {
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");

    expect(repoint("v1.0.0", "--yes").status).toBe(0);

    expect(git(["tag", "-l", "--format=%(contents)", "v1.0.0"], origin).trim()).toBe("release one");
  });

  it("leaves the remote tag where it was when the push is rejected", () => {
    // The remote refuses to move a tag but would allow deleting it: the old
    // delete-then-push order left the release with no tag at all.
    const hook = path.join(origin, "hooks", "pre-receive");
    fs.writeFileSync(
      hook,
      [
        "#!/bin/sh",
        "while read old new ref; do",
        '  case "$ref" in refs/tags/*)',
        '    [ "$new" = "0000000000000000000000000000000000000000" ] || exit 1;;',
        "  esac",
        "done",
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 }
    );
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const oldTag = remoteTag("v1.0.0");

    const run = repoint("v1.0.0", "--yes");

    expect(run.status).not.toBe(0);
    expect(remoteTag("v1.0.0")).toBe(oldTag);
  });

  it("--dry-run changes nothing locally or remotely", () => {
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const localHead = git(["rev-parse", "HEAD"]);
    const oldTag = remoteTag("v1.0.0");

    const run = repoint("v1.0.0", "--dry-run");

    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain("[dry-run] git add -u");
    expect(run.out).toContain("[dry-run] git push --force origin refs/tags/v1.0.0");
    expect(git(["rev-parse", "HEAD"])).toBe(localHead);
    expect(git(["status", "--porcelain"])).toContain("M tracked.txt");
    expect(remoteTag("v1.0.0")).toBe(oldTag);
    expect(git(["rev-parse", "refs/heads/main"], origin)).toBe(localHead);
  });

  it("rejects a missing tag argument and unknown flags", () => {
    expect(repoint().status).toBe(1);
    expect(repoint("v1.0.0", "--bogus").status).toBe(1);
  });

  it("asks GitHub, read-only, whether the tag has a release", () => {
    expect(repoint("v1.0.0", "--yes").status).toBe(0);
    expect(fs.readFileSync(curlLog, "utf8").trim()).toBe(
      "https://api.github.com/repos/owner/kai/releases/tags/v1.0.0"
    );
  });

  it("D8: never moves a tag whose release is published, whatever the flags", () => {
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const oldTag = remoteTag("v1.0.0");
    const head = git(["rev-parse", "HEAD"]);
    for (const flags of [["--yes"], ["--yes", "--assume-no-release"], ["--dry-run"]]) {
      const run = repointWith(
        { FAKE_CURL_STATUS: "200", FAKE_CURL_BODY: RELEASE(false) },
        "v1.0.0",
        ...flags
      );
      expect(run.status, run.out).toBe(1);
      expect(run.out).toContain("has a published GitHub release");
    }
    // Refused before anything changed: no commit, no push, the tag where it was.
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["status", "--porcelain"])).toContain("M tracked.txt");
    expect(remoteTag("v1.0.0")).toBe(oldTag);
  });

  it("a tag with only a draft release (a failed publish) may be moved", () => {
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const run = repointWith(
      { FAKE_CURL_STATUS: "200", FAKE_CURL_BODY: RELEASE(true) },
      "v1.0.0",
      "--yes"
    );
    expect(run.status, run.out).toBe(0);
    expect(run.out).toContain("only a draft");
    expect(remoteTag("v1.0.0")).toBe(git(["rev-parse", "HEAD"]));
  });

  it("refuses when the release state cannot be found out, unless told no release exists", () => {
    const oldTag = remoteTag("v1.0.0");
    for (const extra of [{ FAKE_CURL_STATUS: "fail" }, { FAKE_CURL_STATUS: "403" }]) {
      const run = repointWith(extra, "v1.0.0", "--yes");
      expect(run.status, run.out).toBe(1);
      expect(run.out).toContain("could not confirm that v1.0.0 has no published release");
      expect(run.out).toContain("--assume-no-release");
      expect(remoteTag("v1.0.0")).toBe(oldTag);
    }
    // Not a GitHub origin and no --repo: the state cannot be known either.
    const noRepo = repoint("v1.0.0", "--yes", "--no-repo");
    expect(noRepo.status).toBe(1);
    expect(noRepo.out).toContain("origin is not a GitHub repository");
    // The documented override, for a tag the user checked has no release.
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const forced = repointWith(
      { FAKE_CURL_STATUS: "fail" },
      "v1.0.0",
      "--yes",
      "--assume-no-release"
    );
    expect(forced.status, forced.out).toBe(0);
    expect(remoteTag("v1.0.0")).toBe(git(["rev-parse", "HEAD"]));
  });
  it("checks the release configuration for the tag before moving it", () => {
    expect(repoint("v1.0.0", "--yes").status).toBe(0);
    const call = fs.readFileSync(nodeLog, "utf8").trim();
    expect(call).toMatch(
      /scripts\/release\/check-release-config\.mjs v1\.0\.0 --config-only --repo owner\/kai$/
    );
  });

  it("refuses to move the tag when the release run would fail its preflight", () => {
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const head = git(["rev-parse", "HEAD"]);
    const oldTag = remoteTag("v1.0.0");
    for (const flags of [["--yes"], ["--dry-run"], ["--yes", "--assume-no-release"]]) {
      const run = repointWith({ FAKE_NODE_STATUS: "1" }, "v1.0.0", ...flags);
      expect(run.status, run.out).toBe(1);
      expect(run.out).toContain("UPDATE_SIGNING_KEY missing (fake check)");
      expect(run.out).toContain("the release run for v1.0.0 would fail");
    }
    // Nothing changed: no commit, no push, the tag where it was.
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(git(["status", "--porcelain"])).toContain("M tracked.txt");
    expect(remoteTag("v1.0.0")).toBe(oldTag);
  });

  it("refuses when the configuration cannot be checked, unless --skip-config-check", () => {
    const oldTag = remoteTag("v1.0.0");
    const run = repointWith({ FAKE_NODE_STATUS: "2" }, "v1.0.0", "--yes");
    expect(run.status, run.out).toBe(1);
    expect(run.out).toContain("--skip-config-check");
    expect(remoteTag("v1.0.0")).toBe(oldTag);

    fs.writeFileSync(nodeLog, "");
    fs.writeFileSync(path.join(work, "tracked.txt"), "two\n");
    const skipped = repointWith(
      { FAKE_NODE_STATUS: "2" },
      "v1.0.0",
      "--yes",
      "--skip-config-check"
    );
    expect(skipped.status, skipped.out).toBe(0);
    expect(skipped.out).toContain("Release configuration check skipped");
    expect(fs.readFileSync(nodeLog, "utf8")).toBe("");
    expect(remoteTag("v1.0.0")).toBe(git(["rev-parse", "HEAD"]));
  });

  it("a published release is refused before the configuration is even checked", () => {
    const run = repointWith(
      { FAKE_CURL_STATUS: "200", FAKE_CURL_BODY: RELEASE(false), FAKE_NODE_STATUS: "0" },
      "v1.0.0",
      "--yes"
    );
    expect(run.status).toBe(1);
    expect(fs.readFileSync(nodeLog, "utf8")).toBe("");
  });
});
