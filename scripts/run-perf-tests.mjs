#!/usr/bin/env node
/**
 * The perf tier (CI2-07): every wall-clock threshold test, run on purpose instead of inside
 * the functional suite where machine load made them fail. See docs/TESTING.md.
 *
 *   npm run test:perf                 # Vitest perf tests, then the Rust perf_* tests
 *   npm run test:perf -- --js-only    # Vitest only
 *   npm run test:perf -- --rust-only  # Rust only
 *
 * Results go to test-results/perf/: environment.json (the machine), vitest.json (Vitest's
 * report), vitest-perf.jsonl (one line per measurement) and rust-*.log. Numbers are only
 * comparable on the same machine; the thresholds are generous ceilings that catch a real
 * pathology, not a benchmark. Run on a quiet machine. Exits 1 if any perf test fails or if no
 * perf test ran at all.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test-results", "perf");
const args = new Set(process.argv.slice(2));
const runJs = !args.has("--rust-only");
const runRust = !args.has("--js-only");

/** Test files that declare perf-tier tests (perfTest(...) or a PERF_TIER-gated describe). */
export function perfTestFiles(root = ROOT) {
  const found = [];
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "helpers") visit(full);
      } else if (/\.test\.tsx?$/.test(entry.name)) {
        const text = fs.readFileSync(full, "utf8");
        if (/\bperfTest\(|runIf\(PERF_TIER\)/.test(text)) found.push(full);
      }
    }
  };
  for (const dir of ["src/__tests__", "scripts/bench"]) visit(path.join(root, dir));
  return found.map((f) => path.relative(root, f).split(path.sep).join("/")).sort();
}

function run(label, command, commandArgs, logFile) {
  console.log(`\n=== ${label} ===\n$ ${command} ${commandArgs.join(" ")}`);
  const result = spawnSync(command, commandArgs, {
    cwd: ROOT,
    env: { ...process.env, KAI_PERF_TESTS: "1" },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  process.stdout.write(output);
  if (logFile) fs.writeFileSync(path.join(OUT, logFile), output);
  return { status: result.status ?? 1, output };
}

function main() {
  fs.mkdirSync(OUT, { recursive: true });
  fs.rmSync(path.join(OUT, "vitest-perf.jsonl"), { force: true });
  const cpus = os.cpus();
  const environment = {
    at: new Date().toISOString(),
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemMiB: Math.round(os.totalmem() / 1024 / 1024),
    loadAverage: os.loadavg(),
    node: process.version,
    ci: Boolean(process.env.CI),
    runner: process.env.RUNNER_NAME ?? null,
  };
  fs.writeFileSync(path.join(OUT, "environment.json"), `${JSON.stringify(environment, null, 2)}\n`);
  console.log("Perf tier on:", JSON.stringify(environment));

  const failures = [];
  let ran = 0;

  if (runJs) {
    const files = perfTestFiles();
    console.log(`Vitest files with perf tests: ${files.join(", ")}`);
    const vitest = run(
      "Vitest perf tier",
      process.execPath,
      [
        path.join("node_modules", "vitest", "vitest.mjs"),
        "run",
        ...files,
        "-t",
        "\\[perf\\]",
        "--reporter=default",
        "--reporter=json",
        `--outputFile.json=${path.relative(ROOT, path.join(OUT, "vitest.json"))}`,
      ],
      null
    );
    let passed = 0;
    let failed = 0;
    try {
      const report = JSON.parse(fs.readFileSync(path.join(OUT, "vitest.json"), "utf8"));
      for (const file of report.testResults ?? []) {
        for (const t of file.assertionResults ?? []) {
          if (!String(t.fullName ?? t.title).includes("[perf]")) continue;
          if (t.status === "passed") passed++;
          else if (t.status === "failed") failed++;
        }
      }
    } catch (err) {
      failures.push(`Vitest perf tier: no readable report (${err.message})`);
    }
    console.log(`Vitest perf tier: ${passed} passed, ${failed} failed.`);
    ran += passed + failed;
    if (vitest.status !== 0 || failed > 0) failures.push("Vitest perf tier");
  }

  if (runRust) {
    const base = [
      "test",
      "--locked",
      "--no-default-features",
      "--manifest-path",
      "src-tauri/Cargo.toml",
    ];
    // One at a time: the measurements must not compete with each other for the CPU.
    const tail = ["--", "--ignored", "perf_", "--nocapture", "--test-threads=1"];
    for (const [label, target, log] of [
      ["Rust perf tier (lib)", ["--lib"], "rust-lib.log"],
      ["Rust perf tier (PTY integration)", ["--test", "pty_integration_tests"], "rust-pty.log"],
    ]) {
      const result = run(label, "cargo", [...base, ...target, ...tail], log);
      const counts = [...result.output.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)];
      const passed = counts.reduce((n, m) => n + Number(m[1]), 0);
      const failed = counts.reduce((n, m) => n + Number(m[2]), 0);
      console.log(`${label}: ${passed} passed, ${failed} failed.`);
      ran += passed + failed;
      if (result.status !== 0 || failed > 0) failures.push(label);
    }
  }

  console.log(`\nResults in ${path.relative(ROOT, OUT)}/`);
  if (ran === 0) {
    console.error("No perf test ran: the filters matched nothing.");
    process.exit(1);
  }
  if (failures.length > 0) {
    console.error(`Perf tier FAILED: ${failures.join(", ")}`);
    process.exit(1);
  }
  console.log(`Perf tier passed (${ran} tests).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
