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
  it("has the preflight, gate, build, smoke, updater-interop, publish and npm jobs", () => {
    expect(Object.keys(job)).toEqual([
      "preflight",
      "gate",
      "build",
      "smoke",
      "updater-interop",
      "publish",
      "npm-pack",
      "npm-publish",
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
    expect(needs("npm-pack")).toEqual(["gate"]);
    expect(needs("npm-publish").sort()).toEqual(["npm-pack", "publish"]);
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
    expect(permissions(job["npm-publish"], "    ")).toEqual(["contents: read", "id-token: write"]);
    for (const id of ["preflight", "build", "smoke", "updater-interop", "npm-pack"]) {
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
      "AZURE_SIGNING_TENANT_ID",
      "AZURE_SIGNING_CLIENT_ID",
      "AZURE_SIGNING_CLIENT_SECRET",
      "APPLE_CERTIFICATE",
      "APPLE_CERTIFICATE_PASSWORD",
      "APPLE_SIGNING_IDENTITY",
      "APPLE_API_KEY",
      "APPLE_API_KEY_ID",
      "APPLE_API_ISSUER",
      "APPLE_ID",
      "APPLE_PASSWORD",
      "APPLE_TEAM_ID",
      "UPDATE_SIGNING_KEY",
    ]) {
      expect(check, secret).toContain(`${secret}: \${{ secrets.${secret} }}`);
    }
    // Public settings (the mode, signer pins, the Trusted Signing account) are variables.
    for (const variable of [
      "WINDOWS_SIGNING_MODE",
      "WINDOWS_SIGNER_THUMBPRINT",
      "WINDOWS_SIGNER_SUBJECT",
      "AZURE_SIGNING_ENDPOINT",
      "AZURE_SIGNING_ACCOUNT",
      "AZURE_SIGNING_PROFILE",
    ]) {
      expect(check, variable).toContain(`${variable}: \${{ vars.${variable} }}`);
    }
    const require =
      "KAI_REQUIRE_SIGNING: ${{ (startsWith(github.ref, 'refs/tags/v') || needs.preflight.outputs.require_signing == 'true') && '1' || '0' }}";
    expect(job.build).toContain(require);
    expect(job.publish).toContain('KAI_REQUIRE_SIGNING: "1"');
  });

  it("unsigned installers are allowed only through one switch, which a require_signing run turns off", () => {
    expect(workflow.match(/^\s*KAI_ALLOW_UNSIGNED_INSTALLERS:.*$/gm)).toEqual([
      "  KAI_ALLOW_UNSIGNED_INSTALLERS: ${{ inputs.require_signing && '0' || '1' }}",
    ]);
    // The smoke tests verify signatures unless the preflight said "false" for that platform.
    for (const [name, platform, test] of [
      ["Smoke test (Windows)", "windows", "if ($env:REQUIRE_SIGNATURE -ne 'false')"],
      ["Smoke test (macOS)", "macos", '[ "$REQUIRE_SIGNATURE" != "false" ]'],
    ]) {
      expect(job.preflight).toContain(
        `require_${platform}_signature: \${{ steps.check.outputs.require_${platform}_signature }}`
      );
      const smoke = step(job.smoke, name);
      expect(smoke).toContain(
        `REQUIRE_SIGNATURE: \${{ needs.preflight.outputs.require_${platform}_signature }}`
      );
      expect(smoke).toContain(test);
    }
  });

  it("the release notes claim a signature only for a platform whose signature was required", () => {
    const notes = step(job.publish, "Generate release notes from the staged artifacts");
    for (const [name, platform, claim] of [
      ["WINDOWS_SIGNED", "windows", "carry a valid Authenticode signature"],
      ["MACOS_SIGNED", "macos", "notarized by Apple and stapled"],
    ]) {
      expect(notes).toContain(
        `${name}: \${{ needs.preflight.outputs.require_${platform}_signature }}`
      );
      const guard = notes.lastIndexOf(`if [ "$${name}" = "true" ]; then`, notes.indexOf(claim));
      expect(guard).toBeGreaterThan(-1);
      expect(notes.slice(guard, notes.indexOf(claim))).not.toContain("\n            fi\n");
      expect(notes).toContain(`if [ "$${name}" != "true" ]; then`);
    }
    expect(notes).toContain("### Unsigned installers");
  });

  it("signs Windows builds through the bundler and checks every signature afterwards", () => {
    const order = [
      "Compile the app (no signing credentials)",
      "Bundle and sign (",
      "Verify Windows signatures",
      "Remove the Windows signing credentials",
    ].map((n) => job.build.indexOf(`- name: ${n}`));
    expect(order.every((i) => i > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const sign = step(job.build, "Bundle and sign (");
    expect(sign).toContain("if: runner.os == 'Windows'");
    expect(sign).toContain("./scripts/release/windows-sign.ps1 -Prepare");
    expect(sign).toContain("npx tauri bundle --bundles ${{ matrix.bundles }} --config $config");
    expect(sign).toContain("./scripts/release/windows-sign.ps1 -Cleanup");
    expect(sign.indexOf("-Prepare")).toBeLessThan(sign.indexOf("npx tauri bundle"));
    expect(step(job.build, "Remove the Windows signing credentials")).toContain(
      "if: always() && runner.os == 'Windows'"
    );
    expect(step(job.build, "Remove the Windows signing credentials")).toContain(
      "windows-sign.ps1 -Cleanup"
    );
  });

  it("D5: compiles without signing secrets; the certificate reaches only the bundle-and-sign step", () => {
    const compile = step(job.build, "Compile the app (no signing credentials)");
    expect(compile).toContain(
      "npx tauri build --no-bundle --config src-tauri/tauri.bundled-node.conf.json -- --locked"
    );
    expect(compile).not.toMatch(/secrets\./);
    // The bundler for Linux/macOS packages only; nothing compiles after the compile step.
    expect(step(job.build, "Bundle (${{ matrix.bundles }})")).toContain("npx tauri bundle");
    expect(job.build).not.toContain("tauri-apps/tauri-action");
    // Every step of the build job that reads a secret, by name.
    const steps = job.build.split(/\n(?= {6}- name: )/).slice(1);
    const withSecrets = steps
      .filter((s) => s.includes("secrets."))
      .map((s) => /- name: ([^\n]+)/.exec(s)![1]);
    expect(withSecrets).toEqual([
      "Bundle and sign (${{ matrix.bundles }}, Windows)",
      "Sign, notarize and package (macOS)",
    ]);
    const windows = step(job.build, "Bundle and sign (");
    expect(windows).not.toMatch(/secrets\.APPLE_/);
    expect(windows).not.toMatch(/npm (ci|run)|cargo /);
    const mac = step(job.build, "Sign, notarize and package (macOS)");
    expect(mac).not.toMatch(/secrets\.(WINDOWS|AZURE)_/);
    // No job-level env hands a secret to every step.
    const jobEnv = /\n {4}env:\n((?: {6}[^\n]*\n)+)/.exec(job.build)?.[1] ?? "";
    expect(jobEnv).not.toMatch(/secrets\./);
  });

  it("D3: signing jobs run in the protected release environment, and only when they sign", () => {
    expect(job.preflight).toContain(
      "environment: ${{ (startsWith(github.ref, 'refs/tags/v') || inputs.require_signing || inputs.preflight_only) && 'release' || '' }}"
    );
    expect(job.build).toContain(
      "environment: ${{ needs.preflight.outputs.require_signing == 'true' && matrix.signs && 'release' || '' }}"
    );
    // Only the legs that sign get the environment (and its secrets): Windows and macOS.
    const legs = [...job.build.matchAll(/- os: (\S+)\n((?: {12}[^\n]*\n)+)/g)].map((m) => ({
      os: m[1],
      signs: m[2].includes("signs: true"),
    }));
    expect(legs.filter((l) => l.signs).map((l) => l.os)).toEqual([
      "windows-latest",
      "windows-11-arm",
      "macos-15",
      "macos-15-intel",
    ]);
    for (const id of ["updater-interop", "publish", "npm-publish"]) {
      expect(job[id], id).toMatch(/\n {4}environment: release\n/);
    }
    // The interop job (the real updater key) still runs only when signing is required.
    expect(job["updater-interop"]).toContain(
      "if: startsWith(github.ref, 'refs/tags/v') || needs.preflight.outputs.require_signing == 'true'"
    );
    for (const id of ["gate", "smoke", "npm-pack"]) {
      expect(job[id], id).not.toMatch(/\n {4}environment:/);
      expect(job[id], id).not.toMatch(/secrets\.(WINDOWS|AZURE|APPLE|UPDATE)/);
    }
  });

  it("preflight_only checks the real secrets with a tag's rules, and runs nothing else", () => {
    // The input exists, is a boolean and is off unless ticked.
    expect(workflow).toMatch(
      /\n {6}preflight_only:\n {8}description: [^\n]+\n {8}type: boolean\n {8}required: false\n {8}default: false\n/
    );
    // It enters the release environment (the secrets) and makes signing required ...
    expect(step(job.preflight, "Check signing credentials")).toContain(
      "KAI_REQUIRE_SIGNING: ${{ (inputs.require_signing || inputs.preflight_only) && '1' || '' }}"
    );
    // ... while KAI_ALLOW_UNSIGNED_INSTALLERS stays as a tag has it: only require_signing
    // turns it off (the test above pins that line).
    expect(workflow).not.toMatch(/KAI_ALLOW_UNSIGNED_INSTALLERS:[^\n]*preflight_only/);
    // Every job after the preflight needs the gate, directly or through build, and the gate is
    // skipped: nothing is built, signed, smoke-tested or published.
    expect(job.gate).toContain("if: ${{ !inputs.preflight_only }}");
    const reachesGate = (id: string): boolean =>
      id === "gate" || needs(id).some((n) => n !== "preflight" && reachesGate(n));
    for (const id of Object.keys(job).filter((id) => id !== "preflight")) {
      expect(reachesGate(id), `${id} must depend on the gate`).toBe(true);
      // An always() would run a job whose needs were skipped.
      expect(job[id], id).not.toMatch(/\n {4}if: [^\n]*(always|failure|cancelled)\(\)/);
    }
  });

  it("Linux bundles are built on the oldest release their smoke tests install on (glibc)", () => {
    // A binary needs the glibc of the machine that built it: built on 24.04 (glibc 2.39), it
    // does not start on 22.04 (2.35). Every Linux leg builds on Ubuntu 22.04, and the oldest
    // image any Linux smoke test uses is ubuntu:22.04.
    const linuxLegs = [...job.build.matchAll(/- os: (\S+)\n {12}target-name: (linux-\S+)/g)];
    expect(linuxLegs.map((m) => [m[2], m[1]])).toEqual([
      ["linux-x86_64", "ubuntu-22.04"],
      ["linux-aarch64", "ubuntu-22.04-arm"],
    ]);
    const images = [...job.smoke.matchAll(/image: "ubuntu:(\d+\.\d+)"/g)].map((m) => m[1]);
    expect(images.length).toBeGreaterThan(0);
    for (const version of images) expect(Number(version)).toBeGreaterThanOrEqual(22.04);
  });

  it("the Linux smoke test cannot hang silently, and says why it failed without the log", () => {
    const smoke = readFileSync(
      resolve(__dirname, "../../scripts/release/smoke-linux.sh"),
      "utf8"
    ).replace(/\r\n/g, "\n");
    // Every package manager run (network) has a time limit; a hang names its step.
    const pmCalls = smoke
      .split("\n")
      .filter(
        (l) => !/^\s*#/.test(l) && /\b(apt-get|dnf) (-[a-zA-Z]|install|remove|update)/.test(l)
      );
    expect(pmCalls.length).toBeGreaterThan(5);
    for (const line of pmCalls) expect(line, line).toMatch(/bounded "\$PM_TIMEOUT" (apt-get|dnf) /);
    expect(smoke).toContain('timeout -k 10 "$CMD_TIMEOUT" "$VERSION_BIN" --version');
    // The reason reaches the run page as an annotation (job logs need extra access).
    expect(smoke).toMatch(/printf '::error title=Smoke test failed/);
  });

  it("L9: artifact names use one sanitised label, never a raw branch name", () => {
    const label = step(job.preflight, "Label for the workflow artifacts");
    expect(label).toContain("tr -c 'A-Za-z0-9._-' '-'");
    expect(job.preflight).toContain("artifact_label: ${{ steps.label.outputs.label }}");
    expect(workflow).not.toContain("github.ref_name || inputs.version");
    expect(job.build).toContain(
      "name: kai-${{ needs.preflight.outputs.artifact_label }}-${{ matrix.artifact-suffix }}"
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
      "name: kai-${{ needs.preflight.outputs.artifact_label }}-${{ matrix.artifact }}"
    );
    expect(job.smoke).toContain("RequireSignature");
    expect(job.smoke).toContain("--require-signature");
    // L8: pinned to the expected signer, not any valid signature.
    const win = step(job.smoke, "Smoke test (Windows)");
    expect(win).toContain("WINDOWS_SIGNER_THUMBPRINT: ${{ vars.WINDOWS_SIGNER_THUMBPRINT }}");
    expect(win).toContain("WINDOWS_SIGNER_SUBJECT: ${{ vars.WINDOWS_SIGNER_SUBJECT }}");
    expect(win).toContain('ExpectedThumbprint = "$env:WINDOWS_SIGNER_THUMBPRINT"');
    expect(win).toContain('ExpectedSubject = "$env:WINDOWS_SIGNER_SUBJECT"');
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

  it("a tag with a suffix (v1.0.0-rc.1) is published as a prerelease and never as latest", () => {
    expect(step(job.publish, "Create the draft release with the verified artifacts")).toContain(
      "prerelease: ${{ contains(github.ref_name, '-') }}"
    );
    const publish = step(job.publish, "Publish the release");
    expect(publish).toContain(
      '*-*) gh release edit "$TAG" --draft=false --prerelease --latest=false ;;'
    );
    expect(publish).toContain('*) gh release edit "$TAG" --draft=false --latest ;;');
  });

  it("L7: the draft's assets are downloaded and compared byte for byte before publishing", () => {
    const confirm = step(
      job.publish,
      "Confirm the draft holds exactly this version's verified assets"
    );
    expect(confirm).toContain('gh release download "$TAG" --dir draft-check');
    expect(confirm).toContain(
      "find release-artifacts release-signing release-sbom -type f -print0"
    );
    expect(confirm).toContain(
      'KAI_RELEASE_VERSION="$VERSION" bash scripts/release/verify-release-signing.sh draft-check draft-check src-tauri/update-public-key.hex'
    );
    expect(confirm).toContain("sha256sum --check --strict SHA256SUMS");
  });

  it("the release notes show how to check SHA256SUMS.sig with OpenSSL and the release key", () => {
    const notes = step(job.publish, "Generate release notes from the staged artifacts");
    expect(notes).toContain(
      "openssl pkeyutl -verify -pubin -inkey kai-release-key.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig"
    );
    expect(notes).toContain('openssl pkey -pubin -inform DER -in "$RUNNER_TEMP/release-key.der"');
    expect(notes).toContain("src-tauri/update-public-key.hex");
  });

  it("M6: npm publishing is opt-in, builds without credentials and publishes with provenance", () => {
    const optIn = "if: startsWith(github.ref, 'refs/tags/v') && vars.KAI_PUBLISH_NPM == 'true'";
    expect(job["npm-pack"]).toContain(optIn);
    expect(job["npm-publish"]).toContain(optIn);
    // Third-party code (npm ci, the CLI build) runs only where no token can be minted.
    expect(job["npm-pack"]).toContain("run: npm ci");
    expect(job["npm-pack"]).toContain("npm pack --pack-destination npm-package");
    expect(job["npm-pack"]).not.toMatch(/id-token|secrets\./);
    expect(step(job["npm-pack"], "The package version is the tag's")).toContain(
      'VERSION="${GITHUB_REF_NAME#v}"'
    );
    const publish = job["npm-publish"];
    expect(publish).not.toMatch(/npm ci|npm install|npm run|actions\/checkout/);
    expect(publish).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./); // trusted publishing: no token
    expect(step(publish, "Check the package before publishing")).toContain(
      '[ "$version" = "$VERSION" ]'
    );
    expect(step(publish, "Publish with provenance")).toContain(
      '--provenance --access public --tag "$dist_tag" --ignore-scripts'
    );
    expect(step(publish, "Publish with provenance")).toContain("*-*) dist_tag=next ;;");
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
