// @vitest-environment jsdom
/**
 * REL2-04: a webview reload keeps the window's terminals. The backend half (sessions kept,
 * output held, handed over once) is tested against real shells in
 * src-tauri/tests/pty_integration_tests.rs (test_27..test_32) and pty.rs; this file tests
 * the page's half: what the old page saves, how the new page rebuilds its tabs around the
 * sessions the backend kept, and that nothing is started twice, dropped or offered twice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { act, type RefObject } from "react";
import {
  RELOAD_SEED_KEY,
  MIN_PANE_SNAPSHOT_CHARS,
  buildReattachSeed,
  buildReloadSeed,
  isReattachSeed,
  perPaneSnapshotBudget,
  saveReloadSeed,
  takeDetachedSessions,
  takeReattachSeed,
  takeReloadSeed,
  type DetachedSession,
  type ReloadCapturable,
  type SavedReload,
} from "../services/reloadReattach";
import { guardReloadShortcuts, isReloadShortcut } from "../services/reloadKeys";
import { useTabs } from "../hooks/useTabs";
import { useSessionPersistence } from "../hooks/useSessionPersistence";
import { useReloadSeed } from "../hooks/useReloadSeed";
import { LAYOUT_KEY } from "../services/tabFactory";
import type { PaneCapture } from "../services/tabHandoff";
import type { TerminalTab } from "../types/terminal";
import type { WindowSeed } from "../services/terminalWindows";

vi.mock("../services/appWindow", () => ({
  closeAppWindow: vi.fn(async () => false),
  onIndividualWindowClose: vi.fn(() => () => {}),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// ---------------------------------------------------------------------------------------
// The tabs of a window just before it reloads: an idle shell, a split tab with a long-running
// command and output still arriving, and a pane that was itself still attaching.
// ---------------------------------------------------------------------------------------
const tab = (id: string, title: string, panes: TerminalTab["panes"]): TerminalTab => ({
  id,
  title,
  status: "connected",
  panes,
  activePaneId: panes[panes.length - 1].id,
  splitDirection: panes.length > 1 ? "vertical" : "none",
});

const TABS: TerminalTab[] = [
  tab("t1", "idle", [{ id: "p1", status: "connected" }]),
  tab("t2", "build", [
    { id: "p2", status: "connected", cwd: "C:\\work" },
    { id: "p3", status: "connected" },
  ]),
  tab("t3", "attaching", [
    {
      id: "p4",
      status: "connecting",
      adopt: { ptyId: "pty-4", snapshot: "OLD-SCREEN", cols: 90, rows: 20 },
    },
  ]),
];

function capturable(capture: PaneCapture | null, seen?: number[]): ReloadCapturable {
  return {
    reloadCapture: (max) => {
      seen?.push(max);
      return capture;
    },
  };
}

const detached = (id: string, extra: Partial<DetachedSession> = {}): DetachedSession => ({
  id,
  shell_path: "pwsh.exe",
  cwd: "C:\\work",
  cols: 120,
  rows: 30,
  ...extra,
});

function memoryStorage(quotaChars = Infinity): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => {
      if (v.length > quotaChars) throw new DOMException("full", "QuotaExceededError");
      map.set(k, v);
    },
  };
}

describe("what the page saves on its way out", () => {
  it("records every running shell with its screen, idle or busy, and the active tab", () => {
    const budgets: number[] = [];
    const seed = buildReloadSeed(TABS, "t2", {
      p1: capturable({ ptyId: "pty-1", snapshot: "PROMPT>", cols: 80, rows: 24 }, budgets),
      // A command running, output arriving: the capture takes what xterm has drawn so far.
      p2: capturable({ ptyId: "pty-2", snapshot: "compiling 41%", cols: 100, rows: 30 }, budgets),
      p3: capturable({ ptyId: "pty-3", snapshot: "", cols: 100, rows: 30 }, budgets),
    });
    expect(seed.activeIndex).toBe(1);
    expect(seed.tabs.map((t) => t.title)).toEqual(["idle", "build", "attaching"]);
    expect(seed.tabs[0].panes[0].adopt).toEqual({
      ptyId: "pty-1",
      snapshot: "PROMPT>",
      cols: 80,
      rows: 24,
    });
    expect(seed.tabs[1].panes.map((p) => p.adopt?.ptyId)).toEqual(["pty-2", "pty-3"]);
    expect(seed.tabs[1].panes[0].cwd).toBe("C:\\work");
    // A pane that was still attaching keeps its adoption: the shell is not lost by a second
    // reload in a row.
    expect(seed.tabs[2].panes[0].adopt).toEqual(TABS[2].panes[0].adopt);
    // Every pane is given the same share of the snapshot budget.
    expect(new Set(budgets)).toEqual(new Set([perPaneSnapshotBudget(4)]));
  });

  it("a terminal that fails to capture loses its screen, not its tab", () => {
    const seed = buildReloadSeed([TABS[0]], "t1", {
      p1: {
        reloadCapture: () => {
          throw new Error("renderer gone");
        },
      },
    });
    expect(seed.tabs).toHaveLength(1);
    expect(seed.tabs[0].panes[0].adopt).toBeUndefined();
  });

  it("caps the snapshot budget per pane, with a floor", () => {
    expect(perPaneSnapshotBudget(1)).toBeGreaterThan(perPaneSnapshotBudget(8));
    expect(perPaneSnapshotBudget(10_000)).toBe(MIN_PANE_SNAPSHOT_CHARS);
    expect(perPaneSnapshotBudget(0)).toBe(perPaneSnapshotBudget(1));
  });

  it("round-trips through sessionStorage once, and a later start sees nothing", () => {
    const store = memoryStorage();
    const seed = buildReloadSeed([TABS[0]], "t1", {
      p1: capturable({ ptyId: "pty-1", snapshot: "S", cols: 80, rows: 24 }),
    });
    expect(saveReloadSeed(seed, store)).toBe(true);
    expect(takeReloadSeed(store)).toEqual(seed);
    expect(takeReloadSeed(store)).toBeNull();
    expect(store.getItem(RELOAD_SEED_KEY)).toBeNull();
  });

  it("over quota, saves the tabs without their screens; past that, saves nothing stale", () => {
    const big = "x".repeat(10_000);
    const seed = buildReloadSeed([TABS[0]], "t1", {
      p1: capturable({ ptyId: "pty-1", snapshot: big, cols: 80, rows: 24 }),
    });
    const store = memoryStorage(5_000);
    expect(saveReloadSeed(seed, store)).toBe(true);
    const saved = takeReloadSeed(store);
    expect(saved?.tabs[0].panes[0].adopt).toEqual({
      ptyId: "pty-1",
      snapshot: "",
      cols: 80,
      rows: 24,
    });

    const tiny = memoryStorage(10);
    tiny.setItem(RELOAD_SEED_KEY, "{}");
    expect(saveReloadSeed(seed, tiny)).toBe(false);
    expect(tiny.getItem(RELOAD_SEED_KEY)).toBeNull();
  });

  it("ignores a damaged or foreign saved copy", () => {
    const store = memoryStorage();
    for (const raw of [
      "{not json",
      JSON.stringify({ version: 2, tabs: [] }),
      JSON.stringify({ version: 1, tabs: "x" }),
    ]) {
      store.setItem(RELOAD_SEED_KEY, raw);
      expect(takeReloadSeed(store)).toBeNull();
    }
    // Malformed tabs and panes are dropped, the rest kept.
    store.setItem(
      RELOAD_SEED_KEY,
      JSON.stringify({
        version: 1,
        activeIndex: "1",
        tabs: [
          { title: "ok", panes: [{ id: "a" }] },
          { title: "no panes", panes: [] },
          { title: "bad pane", panes: [{ id: "b", adopt: { ptyId: 3 } }] },
          null,
        ],
      })
    );
    const saved = takeReloadSeed(store);
    expect(saved?.tabs.map((t) => t.title)).toEqual(["ok"]);
    expect(saved?.activeIndex).toBe(0);
  });

  it("the page saves on pagehide, with one listener that goes away on unmount", async () => {
    sessionStorage.clear();
    const tabsRef = { current: [TABS[0]] } as RefObject<TerminalTab[]>;
    const activeTabIdRef = { current: "t1" } as RefObject<string>;
    const terminalRefs = {
      current: { p1: capturable({ ptyId: "pty-1", snapshot: "S", cols: 80, rows: 24 }) },
    } as RefObject<Record<string, ReloadCapturable | null>>;
    const add = vi.spyOn(window, "addEventListener");
    const remove = vi.spyOn(window, "removeEventListener");
    function Saver() {
      useReloadSeed({ tabsRef, activeTabIdRef, terminalRefs });
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(<Saver />));
    expect(add.mock.calls.filter(([n]) => n === "pagehide")).toHaveLength(1);

    window.dispatchEvent(new Event("pagehide"));
    expect(takeReloadSeed()?.tabs[0].panes[0].adopt?.ptyId).toBe("pty-1");

    await act(async () => root.unmount());
    expect(remove.mock.calls.filter(([n]) => n === "pagehide")).toHaveLength(1);
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem(RELOAD_SEED_KEY)).toBeNull();
    add.mockRestore();
    remove.mockRestore();
  });
});

describe("how the reloaded page rebuilds its tabs", () => {
  const saved: SavedReload = buildReloadSeed(TABS, "t3", {
    p1: capturable({ ptyId: "pty-1", snapshot: "PROMPT>", cols: 80, rows: 24 }),
    p2: capturable({ ptyId: "pty-2", snapshot: "compiling", cols: 100, rows: 30 }),
    p3: capturable({ ptyId: "pty-3", snapshot: "", cols: 100, rows: 30 }),
  });

  it("an ordinary start (no session kept) is not a reattach", () => {
    expect(buildReattachSeed(saved, [])).toBeNull();
    expect(buildReattachSeed(null, [])).toBeNull();
  });

  it("puts every kept session back in the pane that showed it, with its screen", () => {
    const seed = buildReattachSeed(
      saved,
      ["pty-1", "pty-2", "pty-3", "pty-4"].map((id) => detached(id))
    );
    expect(isReattachSeed(seed)).toBe(true);
    const tabs = seed!.reattach.tabs;
    expect(tabs.map((t) => t.title)).toEqual(["idle", "build", "attaching"]);
    expect(tabs.flatMap((t) => t.panes.map((p) => p.adopt?.ptyId))).toEqual([
      "pty-1",
      "pty-2",
      "pty-3",
      "pty-4",
    ]);
    expect(tabs[1].panes[0].adopt?.snapshot).toBe("compiling");
    expect(seed!.reattach.activeIndex).toBe(2);
  });

  it("a pane whose shell is gone starts a new one; nothing is attached twice", () => {
    const dup: SavedReload = {
      ...saved,
      tabs: [...saved.tabs, { ...saved.tabs[0], title: "duplicate" }],
    };
    const seed = buildReattachSeed(dup, [detached("pty-1"), detached("pty-3")]);
    const panes = seed!.reattach.tabs.flatMap((t) => t.panes);
    const attached = panes.map((p) => p.adopt?.ptyId).filter(Boolean);
    expect(attached).toEqual(["pty-1", "pty-3"]);
    // pty-2 and pty-4 are gone (closed during the reload): those panes start fresh.
    expect(panes.find((p) => p.id === "p2")?.adopt).toBeUndefined();
    expect(panes.find((p) => p.id === "p4")?.adopt).toBeUndefined();
  });

  it("a kept session nothing accounts for opens in a Recovered tab, never dropped", () => {
    const seed = buildReattachSeed(null, [
      detached("pty-x", { cols: 132, rows: 43, shell_path: "", cwd: "" }),
      detached("pty-y"),
    ]);
    const tabs = seed!.reattach.tabs;
    expect(tabs.map((t) => t.title)).toEqual(["Recovered", "Recovered 2"]);
    expect(tabs[0].panes[0].adopt).toEqual({ ptyId: "pty-x", snapshot: "", cols: 132, rows: 43 });
    expect(tabs[0].shellPath).toBeUndefined();
    expect(tabs[1].cwd).toBe("C:\\work");
    expect(tabs[0].activePaneId).toBe(tabs[0].panes[0].id);
    expect(seed!.reattach.activeIndex).toBe(0);

    const mixed = buildReattachSeed(saved, [detached("pty-1"), detached("pty-new")]);
    expect(mixed!.reattach.tabs.map((t) => t.title)).toEqual([
      "idle",
      "build",
      "attaching",
      "Recovered",
    ]);
  });

  // P3-N1: a reload in the moment between the backend creating a shell and the pane learning
  // its id. The pane saved the token it gave `create_pty`; the backend kept it with the session.
  describe("a shell that was still starting when the page went away (P3-N1)", () => {
    const starting: TerminalTab[] = [tab("t9", "new tab", [{ id: "p9", status: "connecting" }])];
    const spawning: ReloadCapturable = {
      reloadCapture: () => null,
      reloadSpawnToken: () => "tok-9",
    };

    it("the old page saves the pane's spawn token instead of a session id", () => {
      const seed = buildReloadSeed(starting, "t9", { p9: spawning });
      expect(seed.tabs[0].panes[0]).toMatchObject({ id: "p9", spawnToken: "tok-9" });
      expect(seed.tabs[0].panes[0].adopt).toBeUndefined();
      // Round-trips through sessionStorage.
      const store = memoryStorage();
      saveReloadSeed(seed, store);
      expect(takeReloadSeed(store)!.tabs[0].panes[0].spawnToken).toBe("tok-9");
    });

    it("the new page puts that shell back in its pane: no extra Recovered tab", () => {
      const saved = buildReloadSeed(starting, "t9", { p9: spawning });
      const seed = buildReattachSeed(saved, [
        detached("pty-started", { spawn_token: "tok-9", cols: 100, rows: 31 }),
      ]);
      const tabs = seed!.reattach.tabs;
      expect(tabs.map((t) => t.title)).toEqual(["new tab"]);
      expect(tabs[0].panes[0].adopt).toEqual({
        ptyId: "pty-started",
        snapshot: "",
        cols: 100,
        rows: 31,
      });
      // The token has done its job; it is not carried into the new page's tabs.
      expect(tabs[0].panes[0].spawnToken).toBeUndefined();
    });

    it("a token no kept session carries starts the pane fresh; strangers are still recovered", () => {
      const saved = buildReloadSeed(starting, "t9", { p9: spawning });
      const seed = buildReattachSeed(saved, [detached("pty-other", { spawn_token: "tok-x" })]);
      const tabs = seed!.reattach.tabs;
      expect(tabs.map((t) => t.title)).toEqual(["new tab", "Recovered"]);
      expect(tabs[0].panes[0].adopt).toBeUndefined();
      expect(tabs[1].panes[0].adopt?.ptyId).toBe("pty-other");
    });

    it("a session id wins over a token, and one session is never attached twice", () => {
      const saved: SavedReload = {
        version: 1,
        activeIndex: 0,
        tabs: [
          {
            title: "two",
            splitDirection: "vertical",
            activePaneId: "a",
            panes: [
              { id: "a", adopt: { ptyId: "pty-1", snapshot: "", cols: 80, rows: 24 } },
              { id: "b", spawnToken: "tok-1" },
            ],
          },
        ],
      };
      const seed = buildReattachSeed(saved, [detached("pty-1", { spawn_token: "tok-1" })]);
      const panes = seed!.reattach.tabs[0].panes;
      expect(panes.map((p) => p.adopt?.ptyId)).toEqual(["pty-1", undefined]);
    });

    it("a damaged token in the saved copy is not trusted", () => {
      const store = memoryStorage();
      store.setItem(
        RELOAD_SEED_KEY,
        JSON.stringify({
          version: 1,
          activeIndex: 0,
          tabs: [{ title: "x", splitDirection: "none", panes: [{ id: "p", spawnToken: 42 }] }],
        })
      );
      expect(takeReloadSeed(store)!.tabs).toEqual([]);
    });
  });

  it("takes the sessions exactly once: a second mount of the page gets an ordinary start", async () => {
    const store = memoryStorage();
    saveReloadSeed(saved, store);
    let kept = [detached("pty-1")];
    const take = vi.fn(async () => {
      const out = kept;
      kept = [];
      return out;
    });
    const first = await takeReattachSeed(take, store);
    expect(first!.reattach.tabs[0].panes[0].adopt?.ptyId).toBe("pty-1");
    expect(await takeReattachSeed(take, store)).toBeNull();
    expect(take).toHaveBeenCalledTimes(2);
  });

  it("a failed reattach starts the window normally and consumes the saved copy", async () => {
    const store = memoryStorage();
    saveReloadSeed(saved, store);
    expect(await takeReattachSeed(async () => [], store)).toBeNull();
    expect(store.getItem(RELOAD_SEED_KEY)).toBeNull();

    // The backend call itself failing (not allowed, app shutting down) is the same.
    vi.resetModules();
    vi.doMock("@tauri-apps/api/core", () => ({
      invoke: vi.fn(async () => {
        throw new Error("Command pty_reattach_take not allowed");
      }),
    }));
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fresh = await import("../services/reloadReattach");
      expect(await fresh.takeDetachedSessions()).toEqual([]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.doUnmock("@tauri-apps/api/core");
      vi.resetModules();
    }
  });

  it("asks the backend with the one command a terminal window is granted", async () => {
    vi.resetModules();
    const invoke = vi.fn(async () => [detached("pty-1")]);
    vi.doMock("@tauri-apps/api/core", () => ({ invoke }));
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      const fresh = await import("../services/reloadReattach");
      expect(await fresh.takeDetachedSessions()).toEqual([detached("pty-1")]);
      expect(invoke).toHaveBeenCalledWith("pty_reattach_take");
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.doUnmock("@tauri-apps/api/core");
      vi.resetModules();
    }
    // Outside the desktop app there is nothing to take.
    expect(await takeDetachedSessions()).toEqual([]);
  });
});

describe("the reloaded window", () => {
  interface Api {
    tabsState: ReturnType<typeof useTabs>;
    persistence: ReturnType<typeof useSessionPersistence>;
  }
  let api: Api;
  let seed: WindowSeed | null;
  function Harness() {
    const tabsState = useTabs({
      effectiveShellPath: undefined,
      setLastError: vi.fn(),
      initialSeed: seed,
    });
    const persistence = useSessionPersistence({
      tabs: tabsState.tabs,
      setTabs: tabsState.setTabs,
      setActiveTabId: tabsState.setActiveTabId,
      autoRestoreSession: false,
      offerPrevious: !isReattachSeed(seed),
    });
    api = { tabsState, persistence };
    return null;
  }
  let root: ReturnType<typeof createRoot>;
  beforeEach(() => {
    localStorage.clear();
    root = createRoot(document.createElement("div"));
  });
  afterEach(() => act(() => root.unmount()));

  it("opens with its previous tabs attached to their shells, and no starter tab", async () => {
    const saved = buildReloadSeed(TABS, "t2", {
      p1: capturable({ ptyId: "pty-1", snapshot: "PROMPT>", cols: 80, rows: 24 }),
      p2: capturable({ ptyId: "pty-2", snapshot: "compiling", cols: 100, rows: 30 }),
      p3: capturable({ ptyId: "pty-3", snapshot: "", cols: 100, rows: 30 }),
    });
    seed = buildReattachSeed(
      saved,
      ["pty-1", "pty-2", "pty-3", "pty-4"].map((id) => detached(id))
    );
    await act(async () => root.render(<Harness />));
    const { tabs, activeTabId } = api.tabsState;
    expect(tabs.map((t) => t.title)).toEqual(["idle", "build", "attaching"]);
    expect(activeTabId).toBe(tabs[1].id);
    expect(tabs[1].panes.map((p) => [p.id, p.status, p.adopt?.ptyId])).toEqual([
      ["p2", "connecting", "pty-2"],
      ["p3", "connecting", "pty-3"],
    ]);
    expect(tabs[1].activePaneId).toBe("p3");
  });

  it("does not offer its own still-open session as a previous one to restore", async () => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([{ title: "idle" }, { title: "build" }]));
    seed = buildReattachSeed(null, [detached("pty-1")]);
    await act(async () => root.render(<Harness />));
    expect(api.persistence.pendingRestore).toBeNull();
    expect(api.tabsState.tabs.map((t) => t.title)).toEqual(["Recovered"]);
  });

  it("an ordinary start still offers the previous session", async () => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify([{ title: "idle" }, { title: "build" }]));
    seed = null;
    await act(async () => root.render(<Harness />));
    expect(api.persistence.pendingRestore).not.toBeNull();
    expect(api.tabsState.tabs.map((t) => t.title)).toEqual(["Terminal 1"]);
  });
});

describe("one Tauri listener per page, also after a reload", () => {
  type Handler = (event: { payload: unknown }) => void;
  it("the reloaded page's panes share one registration per event", async () => {
    const registrations: Array<{ name: string; handler: Handler }> = [];
    vi.resetModules();
    vi.doMock("@tauri-apps/api/event", () => ({
      listen: vi.fn(async (name: string, handler: Handler) => {
        registrations.push({ name, handler });
        return () => {};
      }),
    }));
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    try {
      // A reload runs every module afresh: the new page starts with no registration.
      const { PtyService } = await import("../services/ptyService");
      const seen: string[] = [];
      for (const pane of ["p1", "p2", "p3", "p4"]) {
        await PtyService.onPtyOutput((p) => seen.push(`${pane}:${p.id}`));
        await PtyService.onPtyExit(() => {});
      }
      expect(registrations.filter((r) => r.name === "pty-output")).toHaveLength(1);
      expect(registrations.filter((r) => r.name === "pty-exit")).toHaveLength(1);
      registrations[0].handler({ payload: { id: "pty-2", data: "x" } });
      // Each event is delivered once to each pane (each pane filters by its own session).
      expect(seen).toEqual(["p1:pty-2", "p2:pty-2", "p3:pty-2", "p4:pty-2"]);
    } finally {
      delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
      vi.doUnmock("@tauri-apps/api/event");
      vi.resetModules();
    }
  });
});

describe("reload keys in a release build", () => {
  const key = (init: KeyboardEventInit) =>
    new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

  it("recognises F5 and Ctrl/Cmd+R (with Shift), nothing else", () => {
    expect(isReloadShortcut(key({ key: "F5" }), false)).toBe(true);
    expect(isReloadShortcut(key({ key: "F5", ctrlKey: true }), false)).toBe(true);
    expect(isReloadShortcut(key({ key: "r", ctrlKey: true }), false)).toBe(true);
    expect(isReloadShortcut(key({ key: "R", ctrlKey: true, shiftKey: true }), false)).toBe(true);
    expect(isReloadShortcut(key({ key: "r", metaKey: true }), true)).toBe(true);
    expect(isReloadShortcut(key({ key: "r", metaKey: true }), false)).toBe(false);
    expect(isReloadShortcut(key({ key: "r", ctrlKey: true }), true)).toBe(false);
    expect(isReloadShortcut(key({ key: "r", ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(isReloadShortcut(key({ key: "r" }), false)).toBe(false);
  });

  it("swallows an unhandled reload key, and leaves handled keys and other keys alone", () => {
    const remove = guardReloadShortcuts(window, false);
    try {
      const f5 = key({ key: "F5" });
      window.dispatchEvent(f5);
      expect(f5.defaultPrevented).toBe(true);

      const typing = key({ key: "r" });
      window.dispatchEvent(typing);
      expect(typing.defaultPrevented).toBe(false);

      // A handler that already took the key (an app shortcut bound to F5, say) keeps it:
      // the guard does not stop it from propagating or run anything of its own.
      const seen: string[] = [];
      const appShortcut = (e: KeyboardEvent) => {
        if (e.key === "F5") {
          e.preventDefault();
          seen.push("app");
        }
      };
      document.addEventListener("keydown", appShortcut);
      const bound = key({ key: "F5" });
      document.body.dispatchEvent(bound);
      expect(seen).toEqual(["app"]);
      expect(bound.defaultPrevented).toBe(true);
      document.removeEventListener("keydown", appShortcut);
    } finally {
      remove();
    }
    const after = key({ key: "F5" });
    window.dispatchEvent(after);
    expect(after.defaultPrevented).toBe(false);
  });
});
