import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * The release workflow's integrity rules (CI2-01, CI2-02, CI2-03; RELEASE_GUIDE.md section 1).
 * GitHub runs the file, so these checks read it the way releaseProvenance.test.ts does: as text,
 * split into its jobs.
 */
const workflow = readFileSync(
  resolve(__dirname, "../../.github/workflows/release.yml"),
  "utf8"
).replace(/\r\n/g, "\n");

/** The text of each job under `jobs:`, keyed by job id. */
function jobs(): Record<string, string> {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
  const out: Record<string, string> = {};
  const parts = body.split(/\n(?= {2}[a-z][a-z0-9_-]*:\n)/);
  for (const part of parts) {
    const m = /^\s*([a-z][a-z0-9_-]*):\n/.exec(part);
    if (m) out[m[1]] = part;
  }
  return out;
}
const job = jobs();

/** The text of one step, from its `- name:` line to the next step. */
function step(jobText: string, name: string): string {
  const start = jobText.indexOf(`- name: ${name}`);
  expect(start, `step "${name}"`).toBeGreaterThan(-1);
  const next = jobText.indexOf("\n      - name: ", start + 1);
  return jobText.slice(start, next === -1 ? undefined : next);
}
const needs = (id: string) =>
  (/\n {4}needs: \[([^\]]*)\]/.exec(job[id])?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const permissions = (text: string, indent: string) => {
  const m = new RegExp(`\\n${indent}permissions:\\n((?:${indent}  .*\\n|${indent}  #.*\\n)+)`).exec(
    text
  );
  return m
    ? m[1]
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : null;
};

describe("release workflow integrity", () => {
  it("has the preflight, gate, build, smoke, updater-interop and publish jobs", () => {
    expect(Object.keys(job)).toEqual([
      "preflight",
      "gate",
      "build",
      "smoke",
      "updater-interop",
      "publish",
    ]);
  });

  it("publishes only from a tag, after every other job succeeded", () => {
    expect(job.publish).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    expect(needs("publish").sort()).toEqual([
      "build",
      "gate",
      "preflight",
      "smoke",
      "updater-interop",
    ]);
    expect(needs("updater-interop").sort()).toEqual(["gate", "preflight"]);
    expect(needs("build").sort()).toEqual(["gate", "preflight"]);
    expect(needs("smoke").sort()).toEqual(["build", "preflight"]);
    // No job may treat a failure as success: nothing continues on error, nothing publishes on always().
    expect(workflow).not.toMatch(/continue-on-error:\s*true/);
    expect(job.publish).not.toMatch(/if: .*always\(\)/);
  });

  it("is least-privilege: read-only by default, write access only where publishing needs it", () => {
    expect(permissions(workflow, "")).toEqual(["contents: read"]);
    expect(permissions(job.gate, "    ")).toEqual(["contents: read", "actions: read"]);
    expect(permissions(job.publish, "    ")).toEqual([
      "contents: write",
      "id-token: write",
      "attestations: write",
    ]);
    for (const id of ["preflight", "build", "smoke"]) {
      expect(job[id], id).not.toMatch(/: write/);
    }
    // No job gives the GitHub token to the build tooling.
    expect(job.build).not.toContain("GITHUB_TOKEN");
    // The unused Tauri-updater key is not handed to the build any more.
    expect(workflow).not.toContain("TAURI_SIGNING_PRIVATE_KEY");
    expect(workflow).not.toContain("TAURI_KEY_PASSWORD");
  });

  it("requires signing on every tag build, and the preflight checks every credential first", () => {
    const check = step(job.preflight, "Check signing credentials");
    expect(check).toContain("node scripts/release/signing-preflight.mjs --scope all");
    for (const secret of [
      "WINDOWS_CERTIFICATE",
      "WINDOWS_CERTIFICATE_PASSWORD",
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_SIGNING_IDENTITY",
      "APPLE_ID",
      "APPLE_PASSWORD",
      "APPLE_TEAM_ID",
      "UPDATE_SIGNING_KEY",
    ]) {
      expect(check, secret).toContain(`${secret}: \${{ secrets.${secret} }}`);
    }
    const require =
      "KAI_REQUIRE_SIGNING: ${{ (startsWith(github.ref, 'refs/tags/v') || needs.preflight.outputs.require_signing == 'true') && '1' || '0' }}";
    expect(job.build).toContain(require);
    expect(job.smoke).toContain(require);
    expect(job.publish).toContain('KAI_REQUIRE_SIGNING: "1"');
  });

  it("signs Windows builds through the bundler and checks every signature afterwards", () => {
    const order = [
      "Prepare Windows Authenticode signing",
      "Build Tauri bundles",
      "Verify Windows signatures",
      "Remove the Windows signing certificate",
    ].map((n) => job.build.indexOf(`- name: ${n}`));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(step(job.build, "Prepare Windows Authenticode signing")).toContain(
      "windows-sign.ps1 -Prepare"
    );
    expect(step(job.build, "Build Tauri bundles")).toContain(
      "--config ${{ env.KAI_TAURI_SIGN_CONFIG ||"
    );
    expect(step(job.build, "Remove the Windows signing certificate")).toContain(
      "if: always() && runner.os == 'Windows'"
    );
  });

  it("signs and notarizes the macOS app before the disk image is made from it", () => {
    const mac = /- os: macos-15\n[\s\S]*?bundles: (\S+)/.exec(job.build);
    expect(mac?.[1]).toBe("app"); // Tauri no longer makes the DMG from an unsigned app
    expect(step(job.build, "Sign, notarize and package (macOS)")).toContain(
      "scripts/release/macos-package.sh"
    );
    // Signing happens after the build, never by editing the shipped DMG afterwards.
    expect(workflow).not.toContain("codesign --force");
  });

  it("smoke-tests every installer format on every platform, including the Fedora rpm", () => {
    const entries = [
      ...job.smoke.matchAll(
        /- \{ name: "([^"]+)", os: ([^,]+), artifact: ([^,]+), kind: (\w+), format: (\w+)/g
      ),
    ].map((m) => ({ name: m[1], os: m[2], artifact: m[3], kind: m[4], format: m[5] }));
    const has = (artifact: string, format: string) =>
      entries.some((e) => e.artifact === artifact && e.format === format);
    for (const [artifact, format] of [
      ["windows-x86_64", "nsis"],
      ["windows-x86_64", "msi"],
      ["windows-aarch64", "nsis"],
      ["macos-aarch64", "dmg"],
      ["macos-x86_64", "dmg"],
      ["linux-x86_64", "deb"],
      ["linux-x86_64", "rpm"],
      ["linux-x86_64", "appimage"],
      ["linux-aarch64", "deb"],
      ["linux-aarch64", "rpm"],
      ["linux-aarch64", "appimage"],
    ]) {
      expect(has(artifact, format), `${artifact} ${format}`).toBe(true);
    }
    expect(job.smoke).toMatch(/format: rpm, image: "fedora:\d+"/);
    expect(job.smoke).toContain("fail-fast: false");
    // The installers under test are the ones the build uploaded, not something rebuilt.
    expect(job.smoke).toContain(
      "name: kai-${{ github.ref_name || inputs.version }}-${{ matrix.artifact }}"
    );
    expect(job.smoke).toContain("RequireSignature");
    expect(job.smoke).toContain("--require-signature");
  });

  it("never changes a published release and makes a release public only after checking the draft", () => {
    const order = [
      "Refuse to change a published release",
      "Verify every file belongs to this tag's version",
      "Sign release checksums for the in-app updater",
      "Verify the updater signatures before publishing",
      "Attest build provenance of the release files",
      "Create the draft release with the verified artifacts",
      "Confirm the draft holds exactly this version's verified assets",
      "Publish the release",
    ].map((n) => job.publish.indexOf(`- name: ${n}`));
    expect(
      order.every((i) => i > -1),
      String(order)
    ).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(step(job.publish, "Refuse to change a published release")).toContain(
      "is already published"
    );
    expect(step(job.publish, "Create the draft release with the verified artifacts")).toContain(
      "draft: true"
    );
    expect(step(job.publish, "Publish the release")).toContain("--draft=false");
    expect(job.publish).not.toContain("delete-asset");
  });

  it("verifies the updater signature with the key compiled into the app", () => {
    expect(step(job.publish, "Sign release checksums for the in-app updater")).toContain(
      "scripts/sign-release-checksums.sh release-artifacts release-signing src-tauri/update-public-key.hex"
    );
    expect(step(job.publish, "Verify the updater signatures before publishing")).toContain(
      "scripts/release/verify-release-signing.sh release-artifacts release-signing src-tauri/update-public-key.hex"
    );
    const confirm = step(
      job.publish,
      "Confirm the draft holds exactly this version's verified assets"
    );
    expect(confirm).toContain("SHA256SUMS SHA256SUMS.sig");
  });

  it("only builds a tag that is on the default branch and has a green CI run", () => {
    expect(step(job.gate, "Require the tagged commit to be on the default branch")).toContain(
      'git merge-base --is-ancestor "$GITHUB_SHA" "origin/$DEFAULT_BRANCH"'
    );
    expect(job.gate).toContain("- name: Require a green CI run for this commit");
    expect(job.gate).toContain("fetch-depth: 0");
  });
});
