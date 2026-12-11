// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import type { ReleaseAsset, UpdateCheckResult } from "../services/updateService";
import type { TerminalTab } from "../types/terminal";

/**
 * REL2-02: installing an update quits Kai, which ends every terminal in every window. The
 * launch goes through the same running-work guard as closing and quitting: nothing at risk
 * installs at once; running (or unchecked) work is asked about; Cancel starts nothing, stops
 * nothing, and keeps the verified download for later.
 *
 * Real `useCloseGuard` + real `useAppUpdates`; only the Tauri boundary is mocked.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls: string[] = [];
const backend = {
  running: [] as string[],
  unknown: [] as string[],
  /** The next launch is refused with this many more running sessions (work started late). */
  refuseOnce: null as string[] | null,
  launchError: null as string | null,
};

vi.mock("../services/ptyService", () => ({
  isTauriAvailable: () => true,
  PtyService: {
    workReport: vi.fn(async (ids?: string[]) => {
      calls.push(`report:${ids ? ids.join(",") : "all"}`);
      return {
        sessions: 3,
        running: [...backend.running],
        unknown: [...backend.unknown],
      };
    }),
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { path?: string; acknowledged?: string[] }) => {
    if (cmd === "download_update_asset_cmd") {
      calls.push("download");
      return { path: "/dl/kai-setup.exe", filename: "kai-setup.exe", bytes: 1 };
    }
    if (cmd === "launch_update_installer_cmd") {
      calls.push(`launch:${args?.path}:${(args?.acknowledged ?? []).join(",")}`);
      if (backend.launchError) throw new Error(backend.launchError);
      if (backend.refuseOnce) {
        const running = backend.refuseOnce;
        backend.refuseOnce = null;
        throw `work-at-risk:${JSON.stringify({ sessions: 3, running, unknown: [] })}`;
      }
      return { message: "Installing in the background.", unattended: true };
    }
    return null;
  }),
}));

const asset: ReleaseAsset = {
  name: "kai_2.0.0_x64-setup.exe",
  browser_download_url:
    "https://github.com/surajthaqurie/kai-terminal/releases/download/v2.0.0/kai_2.0.0_x64-setup.exe",
  size: 10,
  content_type: null,
};
const found: UpdateCheckResult = {
  currentVersion: "1.0.0",
  latestVersion: "2.0.0",
  updateAvailable: true,
  releaseUrl: null,
  releaseName: null,
  releaseAuthor: null,
  publishedAt: null,
  assets: [asset],
  selectedAsset: asset,
  selectedAssetLabel: "Windows installer",
  error: null,
  checkedAt: 0,
};
vi.mock("../services/updateService", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/updateService")>()),
  checkForUpdates: async () => found,
  recordCheckTime: () => undefined,
  getAppVersion: async () => "1.0.0",
  consumeUpdateOutcome: () => null,
}));
vi.mock("../services/cacheJanitor", () => ({ runCacheJanitor: vi.fn() }));

import { useCloseGuard } from "../hooks/useCloseGuard";
import { INSTALL_DEFERRED_MESSAGE, useAppUpdates } from "../hooks/useAppUpdates";

const tab = {
  id: "t1",
  title: "build",
  status: "connected",
  activePaneId: "p1",
  panes: [{ id: "p1" }, { id: "p2" }],
} as unknown as TerminalTab;

let guard: ReturnType<typeof useCloseGuard>;
let updates: ReturnType<typeof useAppUpdates>;
const setLastError = vi.fn();

function Harness() {
  guard = useCloseGuard({
    tabsRef: { current: [tab] },
    activeTabIdRef: { current: "t1" },
    terminalRefs: {
      current: {
        p1: { handoffSessionId: () => "s1" } as never,
        p2: { handoffSessionId: () => "s2" } as never,
      },
    },
    closeTab: vi.fn(),
    closeActivePane: vi.fn(),
    restoreWorkspace: vi.fn(),
  });
  updates = useAppUpdates({
    autoCheckUpdates: false,
    setLastError,
    protectInstall: guard.protectUpdate,
  });
  return null;
}

let root: Root;

/** Let promise chains and state updates settle. */
const settle = () =>
  act(async () => {
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  });

/** Clicks "Download & install" without waiting for the answer to any question. */
async function clickInstall() {
  await act(async () => {
    void updates.downloadAndInstall();
  });
  await settle();
}

const launches = () => calls.filter((c) => c.startsWith("launch:"));
const downloads = () => calls.filter((c) => c === "download");

beforeEach(async () => {
  calls.length = 0;
  backend.running = [];
  backend.unknown = [];
  backend.refuseOnce = null;
  backend.launchError = null;
  setLastError.mockReset();
  localStorage.clear();
  root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Harness />));
  await act(async () => updates.checkUpdates(true));
});

afterEach(() => act(() => root.unmount()));

describe("installing an update protects running terminal work (REL2-02)", () => {
  it("installs at once, with no question, when nothing is running", async () => {
    await clickInstall();
    expect(guard.pending).toBeNull();
    expect(launches()).toEqual(["launch:/dl/kai-setup.exe:"]);
    expect(updates.updateDownload.status).toBe("installing");
  });

  it("asks before quitting Kai when a command is running anywhere", async () => {
    backend.running = ["s1", "s-other-window"];
    await clickInstall();
    expect(guard.pending?.title).toBe("Install the update now?");
    expect(guard.pending?.message).toContain("(1 in another window)");
    expect(guard.pending?.stopping).toEqual([{ id: "t1", title: "build", running: 1 }]);
    // Asked about every session in every window, and nothing was launched yet.
    expect(calls).toContain("report:all");
    expect(launches()).toEqual([]);
  });

  it("asks when Kai cannot tell whether a terminal is busy", async () => {
    backend.unknown = ["s2"];
    await clickInstall();
    expect(guard.pending?.message).toContain("could not check");
    expect(launches()).toEqual([]);
  });

  it("Cancel starts nothing and stops nothing; the verified download waits", async () => {
    backend.running = ["s1"];
    await clickInstall();
    await act(async () => guard.pending!.cancel());
    await settle();
    expect(launches()).toEqual([]);
    expect(updates.updateDownload).toMatchObject({
      status: "ready",
      localPath: "/dl/kai-setup.exe",
      message: INSTALL_DEFERRED_MESSAGE,
    });
    expect(localStorage.getItem("kai_update_pending")).toBeNull();
  });

  it("Install now later uses the same download, and asks again if work still runs", async () => {
    backend.running = ["s1"];
    await clickInstall();
    await act(async () => guard.pending!.cancel());
    await settle();

    await clickInstall();
    expect(guard.pending?.title).toBe("Install the update now?");
    await act(async () => guard.pending!.confirm());
    await settle();
    expect(downloads()).toHaveLength(1);
    expect(launches()).toEqual(["launch:/dl/kai-setup.exe:s1"]);
    expect(updates.updateDownload.status).toBe("installing");
  });

  it("confirming launches with the sessions the user agreed to end", async () => {
    backend.running = ["s1"];
    backend.unknown = ["s2"];
    await clickInstall();
    await act(async () => guard.pending!.confirm());
    await settle();
    expect(launches()).toEqual(["launch:/dl/kai-setup.exe:s1,s2"]);
  });

  it("asks again when the backend finds work that started after the answer", async () => {
    backend.running = ["s1"];
    backend.refuseOnce = ["s1", "s2"];
    await clickInstall();
    await act(async () => guard.pending!.confirm());
    await settle();
    expect(launches()).toEqual(["launch:/dl/kai-setup.exe:s1"]);
    expect(guard.pending?.message).toContain("2 commands");
    await act(async () => guard.pending!.confirm());
    await settle();
    expect(launches()).toEqual(["launch:/dl/kai-setup.exe:s1", "launch:/dl/kai-setup.exe:s1,s2"]);
  });

  it("a double click starts one download and one question", async () => {
    backend.running = ["s1"];
    await act(async () => {
      void updates.downloadAndInstall();
      void updates.downloadAndInstall();
    });
    await settle();
    await clickInstall(); // and once more while the question is open
    expect(downloads()).toHaveLength(1);
    expect(calls.filter((c) => c === "report:all")).toHaveLength(1);
    expect(launches()).toEqual([]);
  });

  it("while another question is open, the update waits instead of asking over it", async () => {
    backend.running = ["s1"];
    await act(async () => guard.requestCloseWindow());
    await settle();
    expect(guard.pending?.title).toBe("Close this window?");
    await clickInstall();
    expect(guard.pending?.title).toBe("Close this window?");
    expect(launches()).toEqual([]);
    expect(updates.updateDownload.status).toBe("ready");
  });

  it("a failed launch is reported, and the next attempt is not blocked by it", async () => {
    backend.launchError = "Failed to start the installer";
    await clickInstall();
    expect(updates.updateDownload.status).toBe("error");
    expect(setLastError).toHaveBeenCalledWith(expect.stringContaining("Failed to start"));

    backend.launchError = null;
    await clickInstall();
    expect(updates.updateDownload.status).toBe("installing");
  });
});
