// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fs from "fs";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalTab } from "../types/terminal";

/**
 * FUNC-02: the title-bar close button asked before ending running commands, but closing the
 * window any other way (Alt+F4, the taskbar) ended every shell at once. The backend now holds
 * that close back and the page asks, exactly as for the button.
 *
 * REL2-03: the same question follows the shared running-work policy (`runningWork.ts`): a
 * terminal Kai cannot check is protected like a running one, work that starts while the
 * question is open is asked about again, and quitting Kai as a whole (macOS Cmd+Q) is asked
 * about for every window.
 */
const calls: string[] = [];
/** What the backend reports: `ids` run a command, `unknown` could not be checked. */
const busy = { ids: [] as string[], unknown: [] as string[], fail: false };
let listener: ((e: unknown) => void) | undefined;
let quitRefusal: string | null = null;
/** R4: what each window close told the backend the user agreed to end, and its next refusal. */
const closeAcks: (string[] | undefined)[] = [];
let closeRefusal: string | null = null;

vi.mock("../services/ptyService", () => ({
  isTauriAvailable: () => true,
  PtyService: {
    workReport: vi.fn(async (ids?: string[]) => {
      calls.push(`report:${ids ? ids.join(",") : "all"}`);
      if (busy.fail) throw new Error("backend unavailable");
      return { sessions: 2, running: busy.ids, unknown: busy.unknown };
    }),
  },
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, cb: (e: unknown) => void) => {
    listener = cb;
    return () => {
      listener = undefined;
    };
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args?: { acknowledged?: string[]; scope?: string }) => {
    if (cmd === "quit_app") {
      calls.push(`quit:${(args?.acknowledged ?? []).join(",")}`);
      if (quitRefusal) {
        const refusal = quitRefusal;
        quitRefusal = null;
        throw refusal;
      }
      return;
    }
    calls.push(`invoke:${cmd}${args?.scope ? `:${args.scope}` : ""}`);
  }),
}));
vi.mock("../services/appWindow", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/appWindow")>()),
  closeAppWindow: vi.fn(async (acknowledged?: string[]) => {
    closeAcks.push(acknowledged);
    if (closeRefusal) {
      // The backend found more work at risk than the user agreed to end (R4).
      const refusal = closeRefusal;
      closeRefusal = null;
      throw new Error(refusal);
    }
    calls.push("close-window");
    return true;
  }),
}));

import { watchAppQuitRequests, watchWindowCloseRequests } from "../services/appWindow";
import { useCloseGuard } from "../hooks/useCloseGuard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function resetBackend() {
  calls.length = 0;
  busy.ids = [];
  busy.unknown = [];
  busy.fail = false;
  quitRefusal = null;
  closeAcks.length = 0;
  closeRefusal = null;
}

/** What happened, without the status queries. */
const effects = () => calls.filter((c) => !c.startsWith("report:"));

describe("watchWindowCloseRequests", () => {
  beforeEach(() => {
    calls.length = 0;
    listener = undefined;
  });

  it("acknowledges the question first, then hands it to the page", async () => {
    const onRequest = vi.fn(() => calls.push("asked"));
    const off = await watchWindowCloseRequests(onRequest);
    expect(listener).toBeDefined();

    listener!({});
    expect(calls).toEqual(["invoke:close_request_ack", "asked"]);
    expect(onRequest).toHaveBeenCalledTimes(1);

    off();
    expect(listener).toBeUndefined();
  });
});

describe("watchAppQuitRequests", () => {
  beforeEach(() => {
    calls.length = 0;
    listener = undefined;
  });

  it("acknowledges the app-wide question first, then hands it to the page", async () => {
    const onRequest = vi.fn(() => calls.push("asked"));
    const off = await watchAppQuitRequests(onRequest);
    listener!({});
    expect(calls).toEqual(["invoke:close_request_ack:app", "asked"]);
    off();
    expect(listener).toBeUndefined();
  });
});

describe("requestCloseWindow", () => {
  let api: ReturnType<typeof useCloseGuard>;
  let root: Root;
  const tab = {
    id: "t1",
    title: "T",
    status: "connected",
    activePaneId: "p1",
    panes: [{ id: "p1" }, { id: "p2" }],
  } as unknown as TerminalTab;

  function Harness() {
    api = useCloseGuard({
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
    return null;
  }

  beforeEach(async () => {
    resetBackend();
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Harness />));
  });
  afterEach(() => act(() => root.unmount()));

  it("closes at once when nothing is running", async () => {
    await act(async () => api.requestCloseWindow());
    expect(effects()).toEqual(["close-window"]);
    expect(api.pending).toBeNull();
  });

  it("asks when a command is running, and closes only after the user confirms", async () => {
    busy.ids = ["s2"];
    await act(async () => api.requestCloseWindow());
    expect(effects()).toEqual([]);
    expect(api.pending?.title).toMatch(/window/i);

    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
  });

  it("leaves the window open when the user cancels", async () => {
    busy.ids = ["s1", "s2"];
    await act(async () => api.requestCloseWindow());
    await act(async () => api.pending!.cancel());
    expect(effects()).toEqual([]);
    expect(api.pending).toBeNull();
  });

  it("asks when Kai cannot tell whether anything is running (REL2-03)", async () => {
    busy.unknown = ["s1"];
    await act(async () => api.requestCloseWindow());
    expect(effects()).toEqual([]);
    expect(api.pending?.message).toContain("could not check");
    await act(async () => api.pending!.cancel());
    expect(effects()).toEqual([]);
  });

  it("asks when the check itself fails, instead of assuming nothing runs", async () => {
    busy.fail = true;
    await act(async () => api.requestCloseWindow());
    expect(effects()).toEqual([]);
    expect(api.pending?.stopping.map((t) => t.unknown)).toEqual([2]);
  });

  it("asks again about a command that started while the question was open", async () => {
    busy.ids = ["s1"];
    await act(async () => api.requestCloseWindow());
    busy.ids = ["s1", "s2"]; // s2 started a command meanwhile
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual([]);
    expect(api.pending?.message).toContain("2 commands");
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
  });

  it("does not ask again about a command that finished while the question was open", async () => {
    busy.ids = ["s1", "s2"];
    await act(async () => api.requestCloseWindow());
    busy.ids = ["s2"];
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
    expect(api.pending).toBeNull();
  });

  it("tells the backend which sessions the user agreed to end (R4)", async () => {
    busy.ids = ["s2"];
    await act(async () => api.requestCloseWindow());
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
    expect(closeAcks).toEqual([["s2"]]);
  });

  it("passes an empty agreement when nothing needed a question (the backend still checks)", async () => {
    await act(async () => api.requestCloseWindow());
    expect(closeAcks).toEqual([[]]);
  });

  it("asks again when the backend finds more work at the moment of closing (R4)", async () => {
    busy.ids = ["s1"];
    // A shell this page does not show (s9: started during a reload) is running too.
    closeRefusal = `work-at-risk:${JSON.stringify({ sessions: 3, running: ["s1", "s9"], unknown: [] })}`;
    await act(async () => api.requestCloseWindow());
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual([]);
    expect(api.pending?.message).toContain("2 commands");
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
    expect(closeAcks).toEqual([["s1"], ["s1", "s9"]]);
  });

  it("asks even with nothing running here when the backend refuses, and Cancel keeps it open", async () => {
    closeRefusal = `work-at-risk:${JSON.stringify({ sessions: 1, running: ["hidden"], unknown: [] })}`;
    await act(async () => api.requestCloseWindow());
    expect(api.pending).not.toBeNull();
    await act(async () => api.pending!.cancel());
    expect(effects()).toEqual([]);
    expect(closeAcks).toEqual([[]]);
  });

  it("closing the last tab closes the window through the same check (R4)", async () => {
    busy.ids = ["s1"];
    await act(async () => api.requestCloseTab("t1"));
    expect(api.pending?.title).toMatch(/window/i);
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
    expect(closeAcks).toEqual([["s1"]]);
  });

  it("ignores repeated close requests while one is being decided", async () => {
    busy.ids = ["s1"];
    await act(async () => api.requestCloseWindow());
    const first = api.pending;
    await act(async () => api.requestCloseWindow());
    await act(async () => api.requestCloseWindow());
    expect(api.pending).toBe(first);
    expect(calls.filter((c) => c.startsWith("report:"))).toHaveLength(1);
    await act(async () => api.pending!.confirm());
    expect(effects()).toEqual(["close-window"]);
  });
});

describe("requestQuitApp (macOS Cmd+Q: every window)", () => {
  let api: ReturnType<typeof useCloseGuard>;
  let root: Root;
  const tab = {
    id: "t1",
    title: "T",
    status: "connected",
    activePaneId: "p1",
    panes: [{ id: "p1" }],
  } as unknown as TerminalTab;

  function Harness() {
    api = useCloseGuard({
      tabsRef: { current: [tab] },
      activeTabIdRef: { current: "t1" },
      terminalRefs: { current: { p1: { handoffSessionId: () => "s1" } as never } },
      closeTab: vi.fn(),
      closeActivePane: vi.fn(),
      restoreWorkspace: vi.fn(),
    });
    return null;
  }

  beforeEach(async () => {
    resetBackend();
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Harness />));
  });
  afterEach(() => act(() => root.unmount()));

  const quits = () => calls.filter((c) => c.startsWith("quit:"));

  it("looks at every session in every window, and quits at once when nothing runs", async () => {
    await act(async () => api.requestQuitApp());
    expect(calls).toEqual(["report:all", "quit:"]);
    expect(api.pending).toBeNull();
  });

  it("asks first, counting the work in other windows, and Cancel keeps everything", async () => {
    busy.ids = ["s1", "other-window"];
    await act(async () => api.requestQuitApp());
    expect(api.pending?.title).toBe("Quit Kai?");
    expect(api.pending?.message).toContain("(1 in another window)");
    expect(api.pending?.stopping).toEqual([{ id: "t1", title: "T", running: 1 }]);
    await act(async () => api.pending!.cancel());
    expect(quits()).toEqual([]);
  });

  it("quits after the user confirms, naming the work they agreed to end", async () => {
    busy.ids = ["s1"];
    await act(async () => api.requestQuitApp());
    await act(async () => api.pending!.confirm());
    expect(quits()).toEqual(["quit:s1"]);
  });

  it("asks again when the backend finds more work at the moment of quitting", async () => {
    busy.ids = ["s1"];
    quitRefusal = `work-at-risk:${JSON.stringify({ sessions: 2, running: ["s1", "s9"], unknown: [] })}`;
    await act(async () => api.requestQuitApp());
    await act(async () => api.pending!.confirm());
    expect(quits()).toEqual(["quit:s1"]);
    expect(api.pending?.message).toContain("2 commands");
    await act(async () => api.pending!.confirm());
    expect(quits()).toEqual(["quit:s1", "quit:s1,s9"]);
  });

  it("repeated quit requests while asking put one question", async () => {
    busy.ids = ["s1"];
    await act(async () => api.requestQuitApp());
    const first = api.pending;
    await act(async () => api.requestQuitApp());
    expect(api.pending).toBe(first);
    expect(calls.filter((c) => c === "report:all")).toHaveLength(1);
  });
});

describe("wiring that a unit test of each piece would not notice", () => {
  const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "../..", rel), "utf8");

  // App hands the guard to useSystemCloseRequests, which subscribes to both system requests.
  const routesSystemRequestsToGuard = () => {
    const app = read("src/App.tsx");
    expect(app).toMatch(
      /useSystemCloseRequests\(\{\s*requestCloseWindow: closeGuard\.requestCloseWindow,\s*requestQuitApp: closeGuard\.requestQuitApp,?\s*\}\)/
    );
    return read("src/hooks/useSystemCloseRequests.ts");
  };

  it("the app listens for the request and the close button uses the same guard", () => {
    const hook = routesSystemRequestsToGuard();
    expect(hook).toContain("watchWindowCloseRequests(");
    expect(read("src/App.tsx")).toContain("onCloseWindow={closeGuard.requestCloseWindow}");
  });

  it("the app listens for quit requests, and updates go through the same guard", () => {
    expect(routesSystemRequestsToGuard()).toContain("watchAppQuitRequests(");
    expect(read("src/App.tsx")).toContain("protectInstall: closeGuard.protectUpdate");
    const lib = read("src-tauri/src/lib.rs");
    expect(lib).toContain('"kai-quit-requested"');
    expect(read("src/services/appWindow.ts")).toContain('"kai-quit-requested"');
    // The stock macOS Quit ends the process unasked: Kai installs its own menu there.
    expect(lib).toMatch(
      /#\[cfg\(target_os = "macos"\)\]\s*let builder = builder\.menu\(app_menu\);/
    );
    // Granted to the terminal windows only.
    expect(read("src-tauri/capabilities/default.json")).toContain("allow-quit-app");
    expect(read("src-tauri/capabilities/music-pip.json")).not.toContain("quit-app");
    expect(read("src-tauri/capabilities/shared-chat.json")).not.toContain("quit-app");
  });

  it("the page and the backend use the same event and acknowledgement command", () => {
    const lib = read("src-tauri/src/lib.rs");
    const page = read("src/services/appWindow.ts");
    expect(lib).toContain('"kai-close-requested"');
    expect(page).toContain('"kai-close-requested"');
    expect(page).toContain('"close_request_ack"');
    // Granted to the terminal windows only (the ACL test pins the other windows' lists).
    expect(read("src-tauri/capabilities/default.json")).toContain("allow-close-request-ack");
    expect(read("src-tauri/capabilities/music-pip.json")).not.toContain("close-request-ack");
    expect(read("src-tauri/capabilities/shared-chat.json")).not.toContain("close-request-ack");
  });

  it("an unanswered close never ends running work on a timer", () => {
    const lib = read("src-tauri/src/lib.rs");
    expect(lib).toMatch(
      /approve_if_unanswered\(waiting\.label\(\), question\)\s*&& !work_ended_by_closing/
    );
  });
});
