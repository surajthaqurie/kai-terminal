// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellProfile } from "../types/terminal";

/**
 * Application policies lifted out of App.tsx in Phase 5, each tested on its own through a small
 * host component (the suite has no hook-testing library):
 * - useShellSwitch: running-work protection for the footer shell picker (REL2-01);
 * - useTerminalFocus: the keyboard follows the active terminal;
 * - useSystemCloseRequests: Alt+F4 / Cmd+Q go through the close guard;
 * - useStartupDependencyCheck: the one-time setup offer on a clean machine;
 * - useMusicPlayer's user actions: the player lives in the first window, and a deliberate pick
 *   switches it on.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const watchers = vi.hoisted(() => ({
  close: null as null | (() => void),
  quit: null as null | (() => void),
  removed: [] as string[],
  gate: null as Promise<void> | null,
}));
vi.mock("../services/appWindow", () => ({
  watchWindowCloseRequests: async (cb: () => void) => {
    if (watchers.gate) await watchers.gate;
    watchers.close = cb;
    return () => void watchers.removed.push("close");
  },
  watchAppQuitRequests: async (cb: () => void) => {
    if (watchers.gate) await watchers.gate;
    watchers.quit = cb;
    return () => void watchers.removed.push("quit");
  },
}));

const deps = vi.hoisted(() => ({
  check: vi.fn(async (): Promise<unknown> => ({ platform: "windows" })),
  remind: vi.fn(() => true),
}));
vi.mock("../services/dependencyService", () => ({
  checkDependencies: deps.check,
  shouldRemindAtStartup: deps.remind,
}));

import {
  shellOpenedBesideNotice,
  useShellSwitch,
  type ShellSwitchDeps,
} from "../hooks/useShellSwitch";
import { FOCUS_RETRIES, useTerminalFocus } from "../hooks/useTerminalFocus";
import { useSystemCloseRequests } from "../hooks/useSystemCloseRequests";
import {
  DEPENDENCY_CHECK_DELAY_MS,
  useStartupDependencyCheck,
} from "../hooks/useStartupDependencyCheck";
import { useMusicPlayer } from "../hooks/useMusicPlayer";

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

/** Renders `useHook(props)` and returns a getter for its latest result. */
async function renderHook<P, R>(useHook: (props: P) => R, props: P) {
  const result: { current: R | undefined } = { current: undefined };
  function Host(p: { hookProps: P }) {
    result.current = useHook(p.hookProps);
    return null;
  }
  await act(async () => root.render(createElement(Host, { hookProps: props })));
  return {
    get: () => result.current as R,
    rerender: (next: P) => act(async () => root.render(createElement(Host, { hookProps: next }))),
  };
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));

// ---------------------------------------------------------------------------------------------
const PWSH: ShellProfile = {
  id: "pwsh",
  name: "PowerShell 7",
  path: "/opt/pwsh",
  args: [],
  is_default: false,
  is_wsl: false,
};
const report = (running: string[] = [], unknown: string[] = [], sessions = 1) => ({
  sessions,
  running,
  unknown,
});

function shellDeps(over: Partial<ShellSwitchDeps> = {}) {
  const log: string[] = [];
  const d: ShellSwitchDeps = {
    activeTabId: "tab-1",
    activePaneId: "pane-1",
    sessionOf: () => "pty-1",
    queryWork: vi.fn(async () => report()),
    switchInPlace: (t, p, s) => void log.push(`in-place:${t}/${p}:${s.id}`),
    openBeside: (t, p, s) => {
      log.push(`beside:${t}/${p}:${s.id}`);
      return "split";
    },
    notify: (_k, m) => void log.push(`notice:${m}`),
    ...over,
  };
  return { d, log };
}

describe("useShellSwitch (running-work protection, REL2-01)", () => {
  // `sessionOf` is null only for a pane with no shell at all: one that is still attaching to a
  // shell (a moved tab, a reloaded page) reports that shell (R2), and is checked like any other.
  it("switches in place at once when the pane has no shell at all (nothing to keep)", async () => {
    const { d, log } = shellDeps({ sessionOf: () => null });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    expect(log).toEqual(["in-place:tab-1/pane-1:pwsh"]);
    expect(d.queryWork).not.toHaveBeenCalled();
  });

  it("checks a shell the pane is still attaching to, and keeps it when it is running (R2)", async () => {
    const { d, log } = shellDeps({
      sessionOf: () => "pty-attaching",
      queryWork: vi.fn(async () => report(["pty-attaching"])),
    });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(d.queryWork).toHaveBeenCalledWith(["pty-attaching"]);
    expect(log[0]).toBe("beside:tab-1/pane-1:pwsh");
  });

  it("switches in place when the backend reports the shell idle", async () => {
    const { d, log } = shellDeps();
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(d.queryWork).toHaveBeenCalledWith(["pty-1"]);
    expect(log).toEqual(["in-place:tab-1/pane-1:pwsh"]);
  });

  it("opens beside, and says why, when a command is running", async () => {
    const { d, log } = shellDeps({ queryWork: async () => report(["pty-1"]) });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(log).toEqual([
      "beside:tab-1/pane-1:pwsh",
      `notice:${shellOpenedBesideNotice(PWSH, report(["pty-1"]), true, "split")}`,
    ]);
    expect(log[1]).toContain("A command is still running");
    expect(log[1]).toContain("Nothing was stopped");
  });

  it("treats a failed check as unknown: never restarts the shell", async () => {
    const { d, log } = shellDeps({
      queryWork: async () => {
        throw new Error("backend gone");
      },
    });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(log[0]).toBe("beside:tab-1/pane-1:pwsh");
    expect(log[1]).toContain("could not confirm this terminal is idle");
  });

  it("opens beside when the pane's shell changed while it was being checked", async () => {
    let session = "pty-1";
    const { d, log } = shellDeps({
      sessionOf: () => session,
      queryWork: async () => {
        session = "pty-2"; // restarted meanwhile
        return report();
      },
    });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(log[0]).toBe("beside:tab-1/pane-1:pwsh");
  });

  it("ignores further picks while one is being checked, then accepts the next", async () => {
    let answer!: (r: unknown) => void;
    const queryWork = vi.fn(() => new Promise<unknown>((r) => (answer = r)));
    const { d, log } = shellDeps({ queryWork });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    h.get()(PWSH);
    h.get()(PWSH);
    expect(queryWork).toHaveBeenCalledTimes(1);
    answer(report());
    await flush();
    expect(log).toEqual(["in-place:tab-1/pane-1:pwsh"]);

    queryWork.mockImplementation(async () => report());
    h.get()(PWSH);
    await flush();
    expect(queryWork).toHaveBeenCalledTimes(2);
  });

  it("stays silent when nothing could be opened beside the pane", async () => {
    const { d, log } = shellDeps({
      queryWork: async () => report(["pty-1"]),
      openBeside: () => null,
    });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(log).toEqual([]);
  });

  it("does nothing without an active pane", async () => {
    const { d, log } = shellDeps({ activePaneId: null });
    const h = await renderHook(useShellSwitch, d);
    h.get()(PWSH);
    await flush();
    expect(log).toEqual([]);
    expect(d.queryWork).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
describe("useTerminalFocus (the keyboard follows the active terminal)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 16) as never);
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  });
  afterEach(() => vi.unstubAllGlobals());

  it("waits for a pane that mounts a moment later, within a bounded number of tries", async () => {
    let term: { focus: () => void } | null = null;
    const focus = vi.fn();
    const h = await renderHook(useTerminalFocus, {
      activeTabId: "t1",
      getActiveTerminal: () => term,
    });
    h.get()();
    vi.advanceTimersByTime(16 + 50); // first try and one retry: not there yet
    term = { focus };
    vi.advanceTimersByTime(50);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("gives up after the retries when no terminal appears", async () => {
    const get = vi.fn(() => null);
    const h = await renderHook(useTerminalFocus, { activeTabId: "t1", getActiveTerminal: get });
    h.get()();
    vi.advanceTimersByTime(10_000);
    expect(get).toHaveBeenCalledTimes(1 + FOCUS_RETRIES);
    expect(FOCUS_RETRIES).toBe(3); // the bound this policy promises
  });

  it("a newer request replaces a pending one, and unmount cancels it", async () => {
    const focus = vi.fn();
    const h = await renderHook(useTerminalFocus, {
      activeTabId: "t1",
      getActiveTerminal: () => ({ focus }),
    });
    h.get()();
    h.get()();
    vi.advanceTimersByTime(20);
    expect(focus).toHaveBeenCalledTimes(1);

    h.get()();
    await act(async () => root.unmount());
    vi.advanceTimersByTime(1000);
    expect(focus).toHaveBeenCalledTimes(1);
    root = createRoot(host); // for afterEach
  });

  it("hands focus over on a tab switch, but not away from a real control", async () => {
    const focus = vi.fn();
    const props = { activeTabId: "t1", getActiveTerminal: () => ({ focus }) };
    const h = await renderHook(useTerminalFocus, props);
    vi.advanceTimersByTime(100);
    expect(focus).not.toHaveBeenCalled(); // mounting is not a switch

    await h.rerender({ ...props, activeTabId: "t2" });
    vi.advanceTimersByTime(20);
    expect(focus).toHaveBeenCalledTimes(1);

    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    await h.rerender({ ...props, activeTabId: "t3" });
    vi.advanceTimersByTime(100);
    expect(focus).toHaveBeenCalledTimes(1);
    input.remove();
  });
});

// ---------------------------------------------------------------------------------------------
describe("useSystemCloseRequests (Alt+F4 / Cmd+Q ask like the close button)", () => {
  beforeEach(() => {
    watchers.close = null;
    watchers.quit = null;
    watchers.removed.length = 0;
    watchers.gate = null;
  });

  it("routes each system request to the latest handler, and unsubscribes on unmount", async () => {
    const first = { requestCloseWindow: vi.fn(), requestQuitApp: vi.fn() };
    const h = await renderHook(useSystemCloseRequests, first);
    await flush();
    const latest = { requestCloseWindow: vi.fn(), requestQuitApp: vi.fn() };
    await h.rerender(latest);
    watchers.close?.();
    watchers.quit?.();
    expect(latest.requestCloseWindow).toHaveBeenCalledTimes(1);
    expect(latest.requestQuitApp).toHaveBeenCalledTimes(1);
    expect(first.requestCloseWindow).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    expect(watchers.removed.sort()).toEqual(["close", "quit"]);
    root = createRoot(host);
  });

  it("removes watchers that register only after the window's page went away", async () => {
    let open!: () => void;
    watchers.gate = new Promise<void>((r) => (open = r));
    await renderHook(useSystemCloseRequests, {
      requestCloseWindow: vi.fn(),
      requestQuitApp: vi.fn(),
    });
    await act(async () => root.unmount());
    open();
    await flush();
    expect(watchers.removed.sort()).toEqual(["close", "quit"]);
    root = createRoot(host);
  });
});

// ---------------------------------------------------------------------------------------------
describe("useStartupDependencyCheck (one setup offer on a clean machine)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    deps.check.mockClear();
    deps.check.mockImplementation(async () => ({ platform: "windows" }));
    deps.remind.mockReturnValue(true);
  });

  it("checks once, after the start-up delay, and offers the setup when something is missing", async () => {
    const offer = vi.fn();
    await renderHook(({ on }: { on: boolean }) => useStartupDependencyCheck(on, offer), {
      on: true,
    });
    vi.advanceTimersByTime(DEPENDENCY_CHECK_DELAY_MS - 1);
    expect(deps.check).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(1));
    expect(deps.check).toHaveBeenCalledTimes(1);
    expect(offer).toHaveBeenCalledTimes(1);
  });

  it("does nothing in an extra window, nor when nothing is missing", async () => {
    const offer = vi.fn();
    const h = await renderHook(({ on }: { on: boolean }) => useStartupDependencyCheck(on, offer), {
      on: false,
    });
    await act(async () => void vi.advanceTimersByTime(DEPENDENCY_CHECK_DELAY_MS * 2));
    expect(deps.check).not.toHaveBeenCalled();

    deps.remind.mockReturnValue(false);
    await h.rerender({ on: true });
    await act(async () => void vi.advanceTimersByTime(DEPENDENCY_CHECK_DELAY_MS));
    expect(deps.check).toHaveBeenCalledTimes(1);
    expect(offer).not.toHaveBeenCalled();
  });

  it("is cancelled by unmount, and ignores a failing check", async () => {
    const offer = vi.fn();
    await renderHook(() => useStartupDependencyCheck(true, offer), {});
    await act(async () => root.unmount());
    vi.advanceTimersByTime(DEPENDENCY_CHECK_DELAY_MS * 2);
    expect(deps.check).not.toHaveBeenCalled();
    root = createRoot(host);

    deps.check.mockImplementation(async () => {
      throw new Error("no backend");
    });
    await renderHook(() => useStartupDependencyCheck(true, offer), {});
    await act(async () => void vi.advanceTimersByTime(DEPENDENCY_CHECK_DELAY_MS));
    expect(offer).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
describe("useMusicPlayer user actions (player access policy)", () => {
  beforeEach(() => localStorage.clear());

  it("does nothing in an extra window: the player lives in the first one", async () => {
    const enablePlayer = vi.fn();
    const events: string[] = [];
    const onEvent = (e: Event) => void events.push(e.type);
    window.addEventListener("kai-music-next", onEvent);
    const h = await renderHook(useMusicPlayer, {
      showMusicPlayer: false,
      available: false,
      enablePlayer,
    });
    await act(async () => h.get().togglePanelFromUser());
    await act(async () => h.get().command("kai-music-next"));
    expect(h.get().isOpen).toBe(false);
    expect(enablePlayer).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    window.removeEventListener("kai-music-next", onEvent);
  });

  it("opening the panel the first time switches the player on; closing does not", async () => {
    const enablePlayer = vi.fn();
    const h = await renderHook(useMusicPlayer, { showMusicPlayer: false, enablePlayer });
    await act(async () => h.get().togglePanelFromUser());
    expect(h.get().isOpen).toBe(true);
    expect(enablePlayer).toHaveBeenCalledTimes(1);
    await act(async () => h.get().togglePanelFromUser());
    expect(h.get().isOpen).toBe(false);
    expect(enablePlayer).toHaveBeenCalledTimes(1);
  });

  it("a palette pick with the player off switches it on and opens it instead of playing", async () => {
    const enablePlayer = vi.fn();
    const events: string[] = [];
    const onEvent = (e: Event) => void events.push(e.type);
    window.addEventListener("kai-music-mute", onEvent);
    const h = await renderHook(useMusicPlayer, { showMusicPlayer: false, enablePlayer });
    await act(async () => h.get().command("kai-music-mute"));
    expect(enablePlayer).toHaveBeenCalledTimes(1);
    expect(h.get().isOpen).toBe(true);
    expect(events).toEqual([]);

    await h.rerender({ showMusicPlayer: true, enablePlayer });
    await act(async () => h.get().command("kai-music-mute"));
    expect(events).toEqual(["kai-music-mute"]);
    window.removeEventListener("kai-music-mute", onEvent);
  });
});
