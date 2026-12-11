import path from "path";
import { pathToFileURL } from "url";
import { describe, expect, it } from "vitest";

/** A full test run that silently drops a test file must fail (see scripts/check-test-run.mjs). */
type Report = {
  testResults?: Array<{
    name: string;
    assertionResults?: Array<{
      status: string;
      title?: string;
      fullName?: string;
      ancestorTitles?: string[];
    }>;
  }>;
};
type Skip = { file: string; title: string; perf: boolean };
const load = async () =>
  (await import(
    pathToFileURL(path.resolve(__dirname, "../../scripts/check-test-run.mjs")).href
  )) as {
    normalizePath(file: string, platform?: string): string;
    missingFiles(listed: string[], report: Report, platform?: string): string[];
    skippedTests(report: Report, root?: string): Skip[];
    formatSkips(skipped: Skip[]): string;
  };

describe("check-test-run", () => {
  it("names the test files the report has no results for", async () => {
    const { missingFiles } = await load();
    const listed = ["/repo/a.test.ts", "/repo/appShell.test.tsx", "/repo/c.test.ts"];
    const report = { testResults: [{ name: "/repo/a.test.ts" }, { name: "/repo/c.test.ts" }] };
    expect(missingFiles(listed, report, "linux")).toEqual(["/repo/appShell.test.tsx"]);
  });

  it("passes a complete run", async () => {
    const { missingFiles } = await load();
    const listed = ["/repo/a.test.ts"];
    expect(missingFiles(listed, { testResults: [{ name: "/repo/a.test.ts" }] }, "linux")).toEqual(
      []
    );
  });

  it("treats a report with no results as every file missing", async () => {
    const { missingFiles } = await load();
    expect(missingFiles(["/repo/a.test.ts"], {}, "linux")).toEqual(["/repo/a.test.ts"]);
  });

  it("matches Windows paths whatever their slashes or drive-letter case", async () => {
    const { missingFiles, normalizePath } = await load();
    expect(normalizePath("C:\\Repo\\A.test.ts", "win32")).toBe("c:/repo/a.test.ts");
    const report = { testResults: [{ name: "c:\\repo\\src\\a.test.ts" }] };
    expect(missingFiles(["C:/Repo/src/a.test.ts"], report, "win32")).toEqual([]);
  });

  it("keeps case on case-sensitive systems", async () => {
    const { missingFiles } = await load();
    const report = { testResults: [{ name: "/repo/A.test.ts" }] };
    expect(missingFiles(["/repo/a.test.ts"], report, "linux")).toEqual(["/repo/a.test.ts"]);
  });

  it("lists every skipped test by name, with the perf tier counted apart (CI2-06)", async () => {
    const { skippedTests, formatSkips } = await load();
    const report: Report = {
      testResults: [
        {
          name: "/repo/src/__tests__/a.test.ts",
          assertionResults: [
            { status: "passed", title: "works", fullName: "a works" },
            { status: "skipped", title: "needs symlinks", fullName: "a needs symlinks" },
            { status: "skipped", title: "[perf] is fast", fullName: "a [perf] is fast" },
          ],
        },
        {
          name: "/repo/scripts/bench/b.perf.test.ts",
          assertionResults: [
            {
              status: "skipped",
              title: "measures",
              fullName: "[perf] matrix measures",
              ancestorTitles: ["[perf] matrix"],
            },
          ],
        },
      ],
    };
    const skipped = skippedTests(report, "/repo");
    expect(skipped).toEqual([
      { file: "src/__tests__/a.test.ts", title: "a needs symlinks", perf: false },
      { file: "src/__tests__/a.test.ts", title: "a [perf] is fast", perf: true },
      { file: "scripts/bench/b.perf.test.ts", title: "[perf] matrix measures", perf: true },
    ]);
    const text = formatSkips(skipped);
    expect(text).toContain("Skipped tests: 3 (2 perf tier, 1 other).");
    expect(text).toContain("- src/__tests__/a.test.ts > a needs symlinks");
    expect(text).not.toContain("is fast");
  });
});
