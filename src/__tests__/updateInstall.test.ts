// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReleaseAsset } from "../services/updateService";

const invoke = vi.fn();

vi.mock("../services/ptyService", () => ({ isTauriAvailable: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));

import {
  UPDATE_PENDING_KEY,
  applyInstallHint,
  applyNativeArch,
  clearUpdatePending,
  consumeUpdateOutcome,
  downloadAndInstallUpdate,
  isDeferredInstall,
  launchUpdateInstaller,
  markUpdatePending,
} from "../services/updateService";

function asset(name: string): ReleaseAsset {
  return {
    name,
    browser_download_url: `https://github.com/surajthaqurie/kai-terminal/releases/download/v9.9.9/${name}`,
    size: 1024,
    content_type: null,
  };
}

const exe = asset("kai_9.9.9_x64-setup.exe");
const msi = asset("kai_9.9.9_x64_en-US.msi");
const deb = asset("kai_9.9.9_amd64.deb");
const image = asset("kai_9.9.9_amd64.AppImage");
const all = [exe, msi, deb, image];

const exeArm = asset("kai_9.9.9_arm64-setup.exe");
const dmgArm = asset("kai_9.9.9_aarch64.dmg");
const dmgIntel = asset("kai_9.9.9_x64.dmg");
const debArm = asset("kai_9.9.9_arm64.deb");
const releaseAssets = [exe, exeArm, msi, dmgArm, dmgIntel, deb, debArm, image];

describe("applyNativeArch", () => {
  it("keeps the pick when the architecture already matches or is unknown", () => {
    expect(applyNativeArch(dmgIntel, releaseAssets, "x86_64")).toBe(dmgIntel);
    expect(applyNativeArch(dmgArm, releaseAssets, "aarch64")).toBe(dmgArm);
    expect(applyNativeArch(dmgIntel, releaseAssets, null)).toBe(dmgIntel);
  });

  it("moves an Apple Silicon Mac off the Intel .dmg its WebView user agent implies", () => {
    expect(applyNativeArch(dmgIntel, releaseAssets, "aarch64")).toBe(dmgArm);
  });

  it("moves an Intel Mac off the Apple Silicon .dmg", () => {
    expect(applyNativeArch(dmgArm, releaseAssets, "x86_64")).toBe(dmgIntel);
  });

  it("moves Windows and Linux ARM64 to their native installer of the same type", () => {
    expect(applyNativeArch(exe, releaseAssets, "aarch64")).toBe(exeArm);
    expect(applyNativeArch(deb, releaseAssets, "aarch64")).toBe(debArm);
  });

  it("keeps the pick when no installer of that type exists for the architecture", () => {
    // No ARM64 .msi / AppImage in this list: x64 under emulation beats nothing.
    expect(applyNativeArch(msi, [exe, msi], "aarch64")).toBe(msi);
    expect(applyNativeArch(image, [image], "aarch64")).toBe(image);
  });
});

describe("applyInstallHint", () => {
  it("keeps the default pick without a hint", () => {
    expect(applyInstallHint(exe, all, null)).toBe(exe);
  });

  it("updates the AppImage when running from one (not a second system .deb)", () => {
    expect(applyInstallHint(deb, all, "appimage")).toBe(image);
  });

  it("updates through the MSI when Kai was installed by it", () => {
    expect(applyInstallHint(exe, all, "msi")).toBe(msi);
  });

  it("falls back to the default pick when the matching installer is missing", () => {
    expect(applyInstallHint(deb, [deb], "appimage")).toBe(deb);
    expect(applyInstallHint(exe, [exe], "msi")).toBe(exe);
    expect(applyInstallHint(deb, [deb], "rpm")).toBe(deb);
  });

  it("D9: an rpm-based system updates through the .rpm of the same architecture", () => {
    const rpm = asset("kai-9.9.9-1.x86_64.rpm");
    const rpmArm = asset("kai-9.9.9-1.aarch64.rpm");
    const withRpm = [...all, debArm, rpm, rpmArm];
    expect(applyInstallHint(deb, withRpm, "rpm")).toBe(rpm);
    expect(applyInstallHint(debArm, withRpm, "rpm")).toBe(rpmArm);
    // An unknown hint changes nothing.
    expect(applyInstallHint(deb, withRpm, "something")).toBe(deb);
  });
});

describe("downloadAndInstallUpdate (desktop)", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("downloads then hands the file to the installer, which owns its cleanup", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_update_arch_cmd") return "x86_64";
      if (cmd === "get_update_install_hint_cmd") return null;
      if (cmd === "download_update_asset_cmd") {
        return { path: "/tmp/kai-update-x.exe", filename: "x.exe", bytes: 10 };
      }
      if (cmd === "launch_update_installer_cmd") {
        return { message: "Kai will restart", unattended: true };
      }
      throw new Error(`unexpected ${cmd}`);
    });

    const phases: string[] = [];
    const result = await downloadAndInstallUpdate(
      exe,
      null,
      { onInstalling: () => phases.push("installing") },
      all
    );

    expect(result).toEqual({ message: "Kai will restart", unattended: true });
    // The UI is told the download is done before the installer is launched.
    expect(phases).toEqual(["installing"]);
    const cmds = invoke.mock.calls.map((c) => c[0]);
    expect(cmds).toEqual([
      "get_update_arch_cmd",
      "get_update_install_hint_cmd",
      "download_update_asset_cmd",
      "launch_update_installer_cmd",
    ]);
    // Nothing acknowledged: the backend refuses if the install would end running work.
    expect(invoke).toHaveBeenCalledWith("launch_update_installer_cmd", {
      path: "/tmp/kai-update-x.exe",
      acknowledged: [],
    });
  });

  it("hands the launch to the app's running-work guard when one is given (REL2-02)", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      if (cmd === "launch_update_installer_cmd") throw new Error("must not launch by itself");
      return null;
    });
    const launch = vi.fn(async () => ({ message: "guarded", unattended: true }));
    await expect(downloadAndInstallUpdate(exe, null, { launch }, all)).resolves.toEqual({
      message: "guarded",
      unattended: true,
    });
    expect(launch).toHaveBeenCalledWith("p");
  });

  it("keeps the verified download, starting nothing, when the user keeps their work", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_update_asset_cmd")
        return { path: "/dl/kai.exe", filename: "f", bytes: 1 };
      throw new Error(`unexpected ${cmd}`);
    });
    const result = await downloadAndInstallUpdate(exe, null, { launch: async () => null }, all);
    expect(result).toEqual({ deferred: true, path: "/dl/kai.exe" });
    expect(isDeferredInstall(result)).toBe(true);
    expect(invoke.mock.calls.map((c) => c[0])).not.toContain("launch_update_installer_cmd");
  });

  it("installs a deferred download later without downloading it again", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_update_asset_cmd") throw new Error("must not download again");
      return null;
    });
    const launch = vi.fn(async () => ({ message: "ok", unattended: true }));
    await downloadAndInstallUpdate(exe, null, { launch }, all, "/dl/kai.exe");
    expect(launch).toHaveBeenCalledWith("/dl/kai.exe");
  });

  it("passes the acknowledged sessions to the backend, and its refusal back up", async () => {
    const refusal = `work-at-risk:${JSON.stringify({ sessions: 1, running: ["s1"], unknown: [] })}`;
    invoke.mockImplementation(async (cmd: string, args: { acknowledged: string[] }) => {
      if (cmd !== "launch_update_installer_cmd") return null;
      if (args.acknowledged.length === 0) throw refusal;
      return { message: "ok", unattended: true };
    });
    await expect(launchUpdateInstaller("/dl/kai.exe")).rejects.toBe(refusal);
    await expect(launchUpdateInstaller("/dl/kai.exe", ["s1"])).resolves.toEqual({
      message: "ok",
      unattended: true,
    });
  });

  it("downloads the installer that matches the install hint", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_update_install_hint_cmd") return "msi";
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      return { message: "ok", unattended: true };
    });

    await downloadAndInstallUpdate(exe, null, undefined, all);

    expect(invoke).toHaveBeenCalledWith("download_update_asset_cmd", {
      url: msi.browser_download_url,
      filename: msi.name,
    });
  });

  it("downloads the build for the machine's CPU, not the user-agent guess", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_update_arch_cmd") return "aarch64";
      if (cmd === "get_update_install_hint_cmd") return null;
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      return { message: "ok", unattended: true };
    });

    await downloadAndInstallUpdate(dmgIntel, null, undefined, releaseAssets);

    expect(invoke).toHaveBeenCalledWith("download_update_asset_cmd", {
      url: dmgArm.browser_download_url,
      filename: dmgArm.name,
    });
  });

  it("downloads again by itself when the saved installer has vanished", async () => {
    let launches = 0;
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      if (cmd === "launch_update_installer_cmd") {
        launches += 1;
        if (launches === 1) {
          throw new Error("Update installer not found. Please download it again.");
        }
        return { message: "ok", unattended: true };
      }
      return null;
    });

    await expect(downloadAndInstallUpdate(exe, null, undefined, all)).resolves.toEqual({
      message: "ok",
      unattended: true,
    });
    const downloads = invoke.mock.calls.filter((c) => c[0] === "download_update_asset_cmd");
    expect(downloads).toHaveLength(2);
  });

  it("reports the failure when the retry cannot launch either", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      if (cmd === "launch_update_installer_cmd") throw new Error("Update installer not found.");
      return null;
    });

    await expect(downloadAndInstallUpdate(exe, null, undefined, all)).rejects.toThrow(
      "installer not found"
    );
    const downloads = invoke.mock.calls.filter((c) => c[0] === "download_update_asset_cmd");
    expect(downloads).toHaveLength(2);
  });

  it("still installs when the hint command is unavailable", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_update_install_hint_cmd") throw new Error("unknown command");
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      return { message: "ok", unattended: true };
    });

    await expect(downloadAndInstallUpdate(exe, null, undefined, all)).resolves.toEqual({
      message: "ok",
      unattended: true,
    });
  });

  it("surfaces a failed launch so the UI can offer the release page", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "get_update_install_hint_cmd") return null;
      if (cmd === "download_update_asset_cmd") return { path: "p", filename: "f", bytes: 1 };
      throw new Error("Failed to start the installer");
    });

    await expect(downloadAndInstallUpdate(exe, null, undefined, all)).rejects.toThrow(
      "Failed to start the installer"
    );
  });
});

describe("update outcome after the restart", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("reports success when the running version reached the target", () => {
    markUpdatePending("0.1.7", "v0.1.8");
    expect(consumeUpdateOutcome("0.1.8")).toEqual({ kind: "updated", version: "0.1.8" });
    // Reported once only.
    expect(consumeUpdateOutcome("0.1.8")).toBeNull();
  });

  it("reports failure when Kai is still on the old version", () => {
    markUpdatePending("0.1.7", "0.1.8");
    expect(consumeUpdateOutcome("0.1.7")).toEqual({ kind: "failed", version: "0.1.8" });
  });

  it("stays silent without a pending update or when the marker is stale", () => {
    expect(consumeUpdateOutcome("0.1.7")).toBeNull();
    markUpdatePending("0.1.7", "0.1.8", Date.now() - 31 * 60 * 1000);
    expect(consumeUpdateOutcome("0.1.7")).toBeNull();
    expect(localStorage.getItem(UPDATE_PENDING_KEY)).toBeNull();
  });

  it("ignores a corrupt marker and clears a cancelled one", () => {
    localStorage.setItem(UPDATE_PENDING_KEY, "{nope");
    expect(consumeUpdateOutcome("0.1.7")).toBeNull();
    markUpdatePending("0.1.7", "0.1.8");
    clearUpdatePending();
    expect(consumeUpdateOutcome("0.1.7")).toBeNull();
  });
});
