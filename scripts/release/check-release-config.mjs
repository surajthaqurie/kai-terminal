#!/usr/bin/env node
/**
 * Release readiness check: run it BEFORE pushing (or moving) a release tag.
 *
 *   npm run release:check                      # the tag v<package.json version>, HEAD
 *   npm run release:check -- v0.2.5            # a given tag
 *   npm run release:check -- v0.2.4 --config-only   # secrets and settings only (repoint-tag.sh)
 *   options: --repo <owner>/<name>  --ref <commit>  --json
 *
 * Why: the release workflow checks its secrets in the `preflight` job, but only after the tag is
 * pushed, so a missing secret meant a failed run and a moved tag (v0.2.4 went through three).
 * This asks the GitHub API the same questions first, read-only, and applies the SAME rules as the
 * preflight (the CATEGORIES table of signing-preflight.mjs, with a tag's rules), so the two
 * cannot drift apart:
 *
 * - signing: which secrets exist in the `release` environment (plus repository and organization
 *   secrets, which a job in the environment also receives) and the repository/environment
 *   variables; every category the tag build requires must be present;
 * - the `release` environment exists, with required reviewers and deployment rules (section 1.6);
 * - the tag is v<package.json version> and has no published release (releases are immutable);
 * - unless --config-only: the commit is on the default branch and its CI run is green (the
 *   release gate refuses it otherwise);
 * - settings other workflows need (the Bundled Node.js bot, the sign-in app ID): warnings.
 *
 * GitHub returns secret NAMES only, never values, so this cannot tell a wrong key from a right
 * one. The `preflight_only` run of release.yml checks the values themselves (in the release
 * environment, with a tag's rules, building nothing); the summary says how to start it.
 *
 * Token, never printed: GH_TOKEN or GITHUB_TOKEN, else `gh auth token`, else the token Git
 * already stores for github.com (`git credential fill`, never prompting). Listing secret names
 * needs admin access to the repository (classic token: `repo`; fine-grained: Secrets,
 * Environments, Variables, Actions and Contents read).
 *
 * Exit codes: 0 ready, 1 not ready (each problem named), 2 the check could not run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CATEGORIES, checkSigning } from "./signing-preflight.mjs";

export const RELEASE_ENVIRONMENT = "release";
/** The release workflow's tag filter is v*.*.*; the publish job also takes a -suffix (rc). */
export const TAG = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
/** bundled-node.yml opens its pull request as this GitHub App (RELEASE_GUIDE.md 1.5). */
export const BOT = { variable: "KAI_BOT_CLIENT_ID", secret: "KAI_BOT_PRIVATE_KEY" };

const SIGNING_SECRETS = new Set(CATEGORIES.flatMap((c) => c.modes.flatMap((m) => m.secrets)));
const truthy = (v) =>
  ["1", "true", "yes"].includes(
    String(v ?? "")
      .trim()
      .toLowerCase()
  );

/**
 * What a tag build does with KAI_ALLOW_UNSIGNED_INSTALLERS, read from release.yml's top-level
 * env: true while it is `${{ inputs.require_signing && '0' || '1' }}` (a tag has no inputs) or a
 * literal "1". Anything else is read as off, the strict answer.
 */
export function tagAllowsUnsigned(workflowText) {
  const line = /^ {2}KAI_ALLOW_UNSIGNED_INSTALLERS:\s*(.+)$/m.exec(workflowText)?.[1]?.trim();
  if (!line) return false;
  const expr = /^\$\{\{\s*inputs\.require_signing\s*&&\s*'[01]'\s*\|\|\s*'([01])'\s*\}\}$/.exec(
    line
  );
  if (expr) return expr[1] === "1";
  return truthy(line.replace(/^["']|["']$/g, ""));
}

/**
 * The verdict from what GitHub reported. Pure: every network answer is in `facts`.
 *
 * facts = {
 *   tag, packageVersion, allowUnsigned,
 *   release: "none" | "draft" | "published",
 *   environment: null | { reviewers: number, deploymentPolicy: boolean },
 *   secrets: { environment: [...], repository: [...], organization: [...] },
 *   variables: { NAME: value, ... }       // repository variables, environment ones on top
 *   commit?: { sha, defaultBranch, onDefaultBranch: true | false | null (not on GitHub),
 *              ci: null | { status, conclusion, url } }
 * }
 * returns { errors, warnings, signing }
 */
export function evaluateRelease(facts) {
  const errors = [];
  const warnings = [];
  const { tag, packageVersion } = facts;

  // Tag and version.
  if (!TAG.test(tag)) {
    errors.push(
      `${tag} is not a release tag: release.yml starts only for v<major>.<minor>.<patch> (optionally -rc.N)`
    );
  } else if (tag !== `v${packageVersion}`) {
    errors.push(
      `${tag} does not match package.json's version ${packageVersion}: run \`npx changeset version\` and \`npm run version:sync\`, or tag v${packageVersion}`
    );
  }
  if (facts.release === "published") {
    errors.push(
      `${tag} already has a published GitHub release; a published release is never rebuilt or re-tagged: release a new version`
    );
  }

  // The release environment: where the signing secrets must live (RELEASE_GUIDE.md 1.6).
  if (!facts.environment) {
    errors.push(
      `the "${RELEASE_ENVIRONMENT}" environment does not exist: create it (Settings > Environments) and put the signing secrets in it (RELEASE_GUIDE.md 1.6)`
    );
  } else {
    if (facts.environment.reviewers === 0) {
      warnings.push(
        `the "${RELEASE_ENVIRONMENT}" environment has no required reviewers: any run it admits gets the signing secrets without approval (RELEASE_GUIDE.md 1.6)`
      );
    }
    if (!facts.environment.deploymentPolicy) {
      warnings.push(
        `the "${RELEASE_ENVIRONMENT}" environment admits every branch and tag: limit it to v* tags and the default branch (RELEASE_GUIDE.md 1.6)`
      );
    }
  }

  // Signing: the preflight's own rules, with a tag's requirement, on names only. A job in the
  // environment receives environment, repository and organization secrets alike.
  const visible = new Set([
    ...facts.secrets.environment,
    ...facts.secrets.repository,
    ...facts.secrets.organization,
  ]);
  const env = {
    ...facts.variables,
    GITHUB_REF: `refs/tags/${tag}`,
    KAI_REQUIRE_SIGNING: "",
    KAI_ALLOW_UNSIGNED_INSTALLERS: facts.allowUnsigned ? "1" : "0",
  };
  for (const name of SIGNING_SECRETS) env[name] = visible.has(name) ? "(set)" : "";
  const signing = checkSigning(env, { scope: "all", validateValues: false });
  errors.push(...signing.errors);
  warnings.push(...signing.warnings);
  const outside = [...SIGNING_SECRETS].filter(
    (n) => !facts.secrets.environment.includes(n) && visible.has(n)
  );
  if (outside.length) {
    warnings.push(
      `${outside.join(", ")} ${outside.length > 1 ? "are" : "is"} a repository or organization secret: move ${outside.length > 1 ? "them" : "it"} into the "${RELEASE_ENVIRONMENT}" environment, so only approved release runs receive ${outside.length > 1 ? "them" : "it"} (RELEASE_GUIDE.md 1.6)`
    );
  }

  // Settings of the release build itself (release.yml top-level env).
  if (!facts.variables.KAI_AZURE_CLIENT_ID) {
    (truthy(facts.variables.KAI_REQUIRE_SIGNIN_APP) ? errors : warnings).push(
      "the repository variable KAI_AZURE_CLIENT_ID is not set: the build has no built-in Microsoft sign-in app" +
        (truthy(facts.variables.KAI_REQUIRE_SIGNIN_APP)
          ? ", and KAI_REQUIRE_SIGNIN_APP makes that fail the build (RELEASE_GUIDE.md 1.4)"
          : " (RELEASE_GUIDE.md 1.4)")
    );
  }

  // Other workflows: they do not stop a release, but fail on their own schedule.
  const botVar = Boolean(facts.variables[BOT.variable]);
  const botKey = visible.has(BOT.secret);
  if (!botVar || !botKey) {
    const missing = [!botVar && `variable ${BOT.variable}`, !botKey && `secret ${BOT.secret}`]
      .filter(Boolean)
      .join(" and ");
    warnings.push(
      `Bundled Node.js update (bundled-node.yml) is not set up (missing ${missing}): it fails whenever a newer Node.js is released instead of opening its pull request (RELEASE_GUIDE.md 1.5)`
    );
  }

  // The commit the tag will point at: the release gate's own two checks.
  const c = facts.commit;
  if (c) {
    const short = c.sha.slice(0, 12);
    if (c.onDefaultBranch === null) {
      errors.push(
        `${short} is not on GitHub: push it to ${c.defaultBranch} and let CI finish before tagging`
      );
    } else if (!c.onDefaultBranch) {
      errors.push(
        `${short} is not on ${c.defaultBranch}: the release gate refuses it; merge first, then tag the merged commit`
      );
    }
    if (c.onDefaultBranch !== null) {
      if (!c.ci) {
        errors.push(
          `no CI run (ci.yml) exists for ${short}: the release gate refuses the tag; push the commit and let CI finish`
        );
      } else if (c.ci.status !== "completed") {
        warnings.push(
          `CI is still running for ${short} (${c.ci.url}); the release gate waits up to 30 minutes, then fails`
        );
      } else if (c.ci.conclusion !== "success") {
        errors.push(
          `the latest CI run for ${short} ended "${c.ci.conclusion}" (${c.ci.url}): the release gate refuses the tag`
        );
      }
    }
  }

  return { errors, warnings, signing, ok: errors.length === 0 };
}

// ---------------------------------------------------------------------------------------------
// GitHub access (read-only).

/** A token for api.github.com, or null. Never printed. */
export function findToken(env = process.env) {
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    if (env[name]?.trim()) return { token: env[name].trim(), source: name };
  }
  const quiet = { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], timeout: 15000 };
  const gh = spawnSync("gh", ["auth", "token", "--hostname", "github.com"], quiet);
  if (gh.status === 0 && gh.stdout.trim()) return { token: gh.stdout.trim(), source: "gh" };
  const git = spawnSync("git", ["credential", "fill"], {
    ...quiet,
    input: "protocol=https\nhost=github.com\n\n",
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
  });
  const password = /^password=(.+)$/m.exec(git.stdout ?? "")?.[1]?.trim();
  if (git.status === 0 && password) return { token: password, source: "git credential" };
  return null;
}

class ApiError extends Error {
  constructor(path, status, message) {
    super(`GET ${path}: HTTP ${status}${message ? ` (${message})` : ""}`);
    this.status = status;
  }
}

function client(repo, token) {
  const get = async (path, { allow404 = false } = {}) => {
    const res = await fetch(`https://api.github.com${path}`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "kai-release-check",
      },
      signal: AbortSignal.timeout(20000),
    });
    if (allow404 && res.status === 404) return null;
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(path, res.status, body?.message);
    return body;
  };
  /** Every item of a list endpoint (`key` holds the array). */
  const all = async (path, key, opts) => {
    const out = [];
    for (let page = 1; page <= 10; page++) {
      const sep = path.includes("?") ? "&" : "?";
      const body = await get(`${path}${sep}per_page=100&page=${page}`, opts);
      if (!body) return null;
      out.push(...body[key]);
      if (body[key].length < 100) break;
    }
    return out;
  };
  const r = `/repos/${repo}`;
  return { get, all, r };
}

/** Everything evaluateRelease needs, from the GitHub API. */
export async function gatherFacts({ repo, token, tag, sha, configOnly }) {
  const { get, all, r } = client(repo, token);
  const env = encodeURIComponent(RELEASE_ENVIRONMENT);
  const repository = await get(r);

  const environment = await get(`${r}/environments/${env}`, { allow404: true });
  const reviewers = (environment?.protection_rules ?? [])
    .filter((rule) => rule.type === "required_reviewers")
    .reduce((n, rule) => n + (rule.reviewers?.length ?? 0), 0);

  const names = (list) => (list ?? []).map((s) => s.name);
  const environmentSecrets = environment
    ? names(await all(`${r}/environments/${env}/secrets`, "secrets", { allow404: true }))
    : [];
  const repositorySecrets = names(await all(`${r}/actions/secrets`, "secrets"));
  // Organization secrets shared with the repository; a personal repository has none (404).
  let organizationSecrets = [];
  try {
    organizationSecrets = names(
      await all(`${r}/actions/organization-secrets`, "secrets", { allow404: true })
    );
  } catch (e) {
    // 403: the token may not read them; 422: a personal repository (no organization).
    if (e.status !== 403 && e.status !== 422) throw e;
  }
  const variables = {};
  for (const v of (await all(`${r}/actions/variables`, "variables")) ?? []) {
    variables[v.name] = v.value;
  }
  if (environment) {
    const list = await all(`${r}/environments/${env}/variables`, "variables", { allow404: true });
    for (const v of list ?? []) variables[v.name] = v.value;
  }

  const rel = await get(`${r}/releases/tags/${encodeURIComponent(tag)}`, { allow404: true });
  const release = !rel ? "none" : rel.draft ? "draft" : "published";

  let commit;
  if (!configOnly) {
    const defaultBranch = repository.default_branch;
    const cmp = await get(`${r}/compare/${encodeURIComponent(defaultBranch)}...${sha}`, {
      allow404: true,
    }).catch((e) => {
      if (e.status === 422) return null; // GitHub does not know the commit
      throw e;
    });
    const onDefaultBranch = cmp ? cmp.status === "behind" || cmp.status === "identical" : null;
    let ci = null;
    if (cmp) {
      const runs = await get(`${r}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=20`, {
        allow404: true,
      });
      const latest = runs?.workflow_runs?.[0];
      if (latest)
        ci = { status: latest.status, conclusion: latest.conclusion, url: latest.html_url };
    }
    commit = { sha, defaultBranch, onDefaultBranch, ci };
  }

  return {
    environment: environment
      ? { reviewers, deploymentPolicy: Boolean(environment.deployment_branch_policy) }
      : null,
    secrets: {
      environment: environmentSecrets,
      repository: repositorySecrets,
      organization: organizationSecrets,
    },
    variables,
    release,
    commit,
  };
}

// ---------------------------------------------------------------------------------------------

function repoFromOrigin(cwd) {
  try {
    const url = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;
  } catch {
    return null;
  }
}

async function main(argv, env) {
  const here = dirname(fileURLToPath(import.meta.url));
  const root = resolve(here, "../..");
  const opt = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const flags = new Set(["--config-only", "--json"]);
  const valued = new Set(["--repo", "--ref"]);
  let tag;
  for (let i = 0; i < argv.length; i++) {
    if (valued.has(argv[i])) i++;
    else if (flags.has(argv[i])) continue;
    else if (argv[i].startsWith("-")) {
      console.error(`Unknown option ${argv[i]}`);
      return 2;
    } else tag = argv[i];
  }
  const configOnly = argv.includes("--config-only");
  const json = argv.includes("--json");
  const packageVersion = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version;
  tag ??= `v${packageVersion}`;
  const repo = opt("--repo") ?? repoFromOrigin(root);
  if (!repo || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    console.error("Cannot tell the GitHub repository from origin: pass --repo <owner>/<name>.");
    return 2;
  }
  let sha;
  if (!configOnly) {
    try {
      sha = execFileSync("git", ["rev-parse", "--verify", `${opt("--ref") ?? "HEAD"}^{commit}`], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      console.error(`Not a commit: ${opt("--ref") ?? "HEAD"}`);
      return 2;
    }
  }
  const found = findToken(env);
  if (!found) {
    console.error(
      "No GitHub token: set GH_TOKEN (a token with admin access to the repository), log in with `gh auth login`, or let Git store a github.com credential."
    );
    return 2;
  }
  const workflow = readFileSync(resolve(root, ".github/workflows/release.yml"), "utf8");

  let facts;
  try {
    facts = await gatherFacts({ repo, token: found.token, tag, sha, configOnly });
  } catch (e) {
    const hint =
      e.status === 401
        ? `the token from ${found.source} was refused`
        : e.status === 403 || e.status === 404
          ? `the token from ${found.source} cannot read this repository's secrets, variables or environments (it needs admin access)`
          : "GitHub could not be asked";
    console.error(`Release check could not run: ${hint}. ${e.message}`);
    return 2;
  }
  const result = evaluateRelease({
    ...facts,
    tag,
    packageVersion,
    allowUnsigned: tagAllowsUnsigned(workflow),
  });

  if (json) {
    console.log(JSON.stringify({ repo, tag, ...result }, null, 2));
    return result.ok ? 0 : 1;
  }
  console.log(`Release check for ${tag} in ${repo}${sha ? ` at ${sha.slice(0, 12)}` : ""}`);
  console.log(`  (GitHub token from ${found.source}; secret names only, never values)`);
  console.log("\nSigning credentials, with the rules of a tag build:");
  for (const c of result.signing.categories) {
    const mode = c.mode && c.mode !== "default" ? ` [${c.mode}]` : "";
    const detail = c.state === "complete" ? "" : ` (missing: ${c.missing.join(", ")})`;
    console.log(`  ${c.state.padEnd(8)} ${c.label}${mode}${detail}`);
  }
  if (result.warnings.length) {
    console.log("\nWarnings:");
    for (const w of result.warnings) console.log(`  - ${w}`);
  }
  if (result.errors.length) {
    console.log("\nProblems (the release run would fail):");
    for (const e of result.errors) console.log(`  x ${e}`);
    console.log(
      `\nNOT READY: ${result.errors.length} problem(s). Fix them before pushing ${tag} (RELEASE_GUIDE.md, sections 1 and 5).`
    );
    return 1;
  }
  console.log(
    `\nReady by name. GitHub does not show secret values, so a wrong value is caught only by the\n` +
      `preflight itself: run it now, before tagging, with the release environment and a tag's rules\n` +
      `(it builds nothing): Actions > Release Packages > Run workflow > tick "preflight_only",\n` +
      `or: gh workflow run release.yml --repo ${repo} -f preflight_only=true`
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}
