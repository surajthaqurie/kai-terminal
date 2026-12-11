import fs from "fs";
import os from "os";
import path from "path";
import { it } from "vitest";

/**
 * Test tiers and prerequisites (CI2-06, CI2-07). See docs/TESTING.md.
 *
 * PERF TIER. Wall-clock thresholds ("this takes under 500 ms") depend on the machine and on what
 * else it is doing. Inside the normal suite they failed under load while nothing was functionally
 * wrong, so they live here instead: a perf test runs only when `KAI_PERF_TESTS=1`
 * (`npm run test:perf`), and in a normal run it is reported as SKIPPED with `[perf]` at the start
 * of its name, never as passed. The functional assertions of the same code stay in the normal
 * suite. Each measurement is printed and, in the perf tier, appended to
 * `test-results/perf/vitest-perf.jsonl` with the machine it ran on.
 *
 * PREREQUISITES. A test that needs something the machine may lack (file symlinks on Windows
 * without Developer Mode, `git`, `gpg`) skips with a reason when it is missing. Where CI provides
 * it, the skip would hide a broken runner or a broken test, so the job lists it in
 * `KAI_TEST_REQUIRE` (comma separated, or `all`) and a missing prerequisite FAILS instead.
 */

export const PERF_TIER = process.env.KAI_PERF_TESTS === "1";
export const PERF_TAG = "[perf]";

/** A wall-clock test: runs only in the perf tier, otherwise reported as skipped. */
export function perfTest(name: string, fn: () => unknown, timeout?: number) {
  it.runIf(PERF_TIER)(`${PERF_TAG} ${name}`, fn, timeout);
}

/** What a measurement ran on, so numbers from different machines are never compared blind. */
export function measurementEnvironment() {
  const cpus = os.cpus();
  return {
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemMiB: Math.round(os.totalmem() / 1024 / 1024),
    loadAverage: os.loadavg(), // [0, 0, 0] on Windows
    node: process.version,
    ci: Boolean(process.env.CI),
    runner: process.env.RUNNER_NAME ?? null,
  };
}

/**
 * Prints a measurement against its limit and, in the perf tier, records it. Returns `value` so a
 * test reads `expect(recordPerf(...)).toBeLessThan(limit)`.
 */
export function recordPerf(name: string, value: number, unit: string, limit: number): number {
  console.log(`${PERF_TAG} ${name}: ${value.toFixed(1)} ${unit} (limit ${limit} ${unit})`);
  if (PERF_TIER) {
    const dir = path.resolve(__dirname, "../../../test-results/perf");
    fs.mkdirSync(dir, { recursive: true });
    const row = {
      at: new Date().toISOString(),
      name,
      value,
      unit,
      limit,
      environment: measurementEnvironment(),
    };
    fs.appendFileSync(path.join(dir, "vitest-perf.jsonl"), `${JSON.stringify(row)}\n`);
  }
  return value;
}

const required = new Set(
  (process.env.KAI_TEST_REQUIRE ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

/** Whether this run must have `name` (listed in KAI_TEST_REQUIRE, or `all`). */
export function prerequisiteRequired(name: string): boolean {
  return required.has(name) || required.has("all");
}

function missingRequired(name: string, how: string): Error {
  return new Error(
    `test prerequisite "${name}" is missing, and this run requires it (KAI_TEST_REQUIRE=` +
      `${process.env.KAI_TEST_REQUIRE}): ${how}`
  );
}

/**
 * For `describe.skipIf(...)` / `it.skipIf(...)`: true means skip. Throws (the file fails, visibly)
 * when the prerequisite is missing but required in this run.
 */
export function skipWithout(name: string, available: boolean, how: string): boolean {
  if (available) return false;
  if (prerequisiteRequired(name)) throw missingRequired(name, how);
  console.warn(`[skip: ${name}] ${how}`);
  return true;
}

/** Inside a running test: skip it with the reason, or fail when the prerequisite is required. */
export function skipTestWithout(
  ctx: { skip: (note?: string) => void },
  name: string,
  available: boolean,
  how: string
): void {
  if (available) return;
  if (prerequisiteRequired(name)) throw missingRequired(name, how);
  console.warn(`[skip: ${name}] ${how}`);
  ctx.skip(`${name}: ${how}`);
}
