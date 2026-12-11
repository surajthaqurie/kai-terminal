#!/usr/bin/env node
/**
 * Fails a test run that silently left test files out.
 *
 *   node scripts/check-test-run.mjs <vitest-json-report>
 *
 * Seen on a loaded machine: a full `vitest run` dropped `appShell.test.tsx` (102 tests) from its
 * results entirely and still reported success with zero failures. CI only sees "passed", so the
 * file's tests would simply stop counting. This compares the report with the files Vitest's own
 * config selects (`vitest list --filesOnly`, same include/exclude rules) and fails, naming them,
 * when any is missing. Skipped files still appear in the report, so they do not trip it.
 *
 * Skips are listed, never hidden (CI2-06): every skipped test is printed by name, perf-tier
 * tests (`[perf]`, run with `npm run test:perf`) apart from the rest, and the list goes to the
 * GitHub job summary when there is one. `--forbid-skips` fails the run on any skip that is not
 * perf tier: for a step whose whole point is to run tests that skip elsewhere (for example the
 * Windows Job Object step, which provides the helper those tests need).
 *
 *   node scripts/check-test-run.mjs <vitest-json-report> [--forbid-skips] [--no-list-check]
 *
 * `--no-list-check` skips the comparison with `vitest list` (for a run of a few named files).
 */
import { execSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Forward slashes and, on Windows, one case, so both lists compare by path. */
export function normalizePath(file, platform = process.platform) {
  const forward = String(file).replace(/\\/g, "/");
  return platform === "win32" ? forward.toLowerCase() : forward;
}

/** Test files Vitest selected but the report has no result for. */
export function missingFiles(listed, report, platform = process.platform) {
  const ran = new Set((report.testResults ?? []).map((r) => normalizePath(r.name, platform)));
  return listed.filter((file) => !ran.has(normalizePath(file, platform)));
}

export const PERF_TAG = "[perf]";

/**
 * Every skipped test in the report, by file and full name. `perf` marks the perf tier: those
 * are skipped in every normal run by design. Paths are made relative to `root` when given.
 */
export function skippedTests(report, root = "") {
  const prefix = normalizePath(root, "linux").replace(/\/?$/, "/");
  const skipped = [];
  for (const file of report.testResults ?? []) {
    const name = normalizePath(file.name, "linux");
    const rel = root && name.startsWith(prefix) ? name.slice(prefix.length) : name;
    for (const a of file.assertionResults ?? []) {
      if (a.status !== "skipped" && a.status !== "pending" && a.status !== "todo") continue;
      const title = a.fullName || a.title || "";
      const perf = [a.title ?? "", ...(a.ancestorTitles ?? [])].some((t) => t.startsWith(PERF_TAG));
      skipped.push({ file: rel, title, perf });
    }
  }
  return skipped;
}

/** Text listing the skips: perf tier as one count, every other skip by name. */
export function formatSkips(skipped) {
  const perf = skipped.filter((s) => s.perf);
  const other = skipped.filter((s) => !s.perf);
  const lines = [
    `Skipped tests: ${skipped.length} (${perf.length} perf tier, ${other.length} other).`,
  ];
  if (perf.length > 0) {
    lines.push(
      `- ${perf.length} perf-tier tests ([perf]): wall-clock checks, run with npm run test:perf.`
    );
  }
  for (const s of other) lines.push(`- ${s.file} > ${s.title}`);
  return lines.join("\n");
}

function main() {
  const args = process.argv.slice(2);
  const reportPath = args.find((a) => !a.startsWith("--"));
  if (!reportPath) {
    console.error(
      "usage: node scripts/check-test-run.mjs <vitest-json-report> [--forbid-skips] [--no-list-check]"
    );
    process.exit(2);
  }
  const report = JSON.parse(readFileSync(resolve(reportPath), "utf8"));
  const skipped = skippedTests(report, process.cwd());
  const listing = formatSkips(skipped);
  console.log(listing);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `### Vitest: ${report.numPassedTests} passed, ${report.numFailedTests} failed\n\n` +
        "```\n" +
        listing +
        "\n```\n"
    );
  }
  const unexpected = skipped.filter((s) => !s.perf);
  if (args.includes("--forbid-skips") && unexpected.length > 0) {
    console.error(
      `--forbid-skips: ${unexpected.length} test(s) skipped in a step that exists to run them (see above).`
    );
    process.exit(1);
  }
  if (args.includes("--no-list-check")) return;
  // Fixed arguments; a single command string because npx is a .cmd shim on Windows.
  const listed = JSON.parse(
    execSync("npx vitest list --filesOnly --json", {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    })
  ).map((entry) => entry.file);
  const missing = missingFiles(listed, report);
  if (missing.length > 0) {
    console.error(
      `Test run incomplete: ${missing.length} of ${listed.length} test files have no results ` +
        `(the run still reported ${report.numFailedTests ?? "?"} failures):`
    );
    for (const file of missing) console.error(`  - ${file}`);
    console.error("Run them on their own to see why (often a worker that failed to start).");
    process.exit(1);
  }
  console.log(
    `Test run complete: all ${listed.length} test files reported (${report.numPassedTests} passed).`
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
