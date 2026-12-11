import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * CI2-06 / CI2-07: the tier and prerequisite helpers decide whether a test runs, skips or fails,
 * so a mistake in them would quietly stop real tests from running. Each case loads a fresh copy
 * of the module, because KAI_TEST_REQUIRE is read when it loads.
 */
async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return import("./helpers/testTiers");
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("prerequisites", () => {
  it("an available prerequisite never skips", async () => {
    const t = await load({ KAI_TEST_REQUIRE: "" });
    expect(t.skipWithout("git", true, "git missing")).toBe(false);
  });

  it("a missing, optional prerequisite skips with its reason", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const t = await load({ KAI_TEST_REQUIRE: "" });
    expect(t.skipWithout("symlinks", false, "no Developer Mode")).toBe(true);
    expect(warn).toHaveBeenCalledWith("[skip: symlinks] no Developer Mode");
    const skip = vi.fn();
    t.skipTestWithout({ skip }, "symlinks", false, "no Developer Mode");
    expect(skip).toHaveBeenCalledWith("symlinks: no Developer Mode");
  });

  it("a missing prerequisite that the run requires fails instead of skipping", async () => {
    const t = await load({ KAI_TEST_REQUIRE: "git, symlinks" });
    expect(t.prerequisiteRequired("symlinks")).toBe(true);
    expect(t.prerequisiteRequired("gpg")).toBe(false);
    expect(() => t.skipWithout("symlinks", false, "EPERM")).toThrow(
      /prerequisite "symlinks" is missing, and this run requires it/
    );
    const skip = vi.fn();
    expect(() => t.skipTestWithout({ skip }, "git", false, "not on PATH")).toThrow(/requires it/);
    expect(skip).not.toHaveBeenCalled();
  });

  it("`all` requires every prerequisite", async () => {
    const t = await load({ KAI_TEST_REQUIRE: "all" });
    expect(t.prerequisiteRequired("anything")).toBe(true);
  });
});

describe("perf tier", () => {
  it("is off unless KAI_PERF_TESTS=1, so wall-clock tests are skipped in a normal run", async () => {
    expect((await load({ KAI_PERF_TESTS: undefined })).PERF_TIER).toBe(false);
    expect((await load({ KAI_PERF_TESTS: "true" })).PERF_TIER).toBe(false);
    expect((await load({ KAI_PERF_TESTS: "1" })).PERF_TIER).toBe(true);
  });

  it("recordPerf returns the value it reports and names the machine it ran on", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const t = await load({ KAI_PERF_TESTS: undefined });
    expect(t.recordPerf("probe", 12.34, "ms", 500)).toBe(12.34);
    expect(log).toHaveBeenCalledWith("[perf] probe: 12.3 ms (limit 500 ms)");
    const env = t.measurementEnvironment();
    expect(env.platform).toBe(process.platform);
    expect(env.cpuCount).toBeGreaterThan(0);
    expect(env.node).toBe(process.version);
  });
});
