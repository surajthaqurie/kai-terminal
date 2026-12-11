// @vitest-environment jsdom
/**
 * Characterization tests for the <App /> shell: tabs, panes, shortcuts,
 * crash-loop guards, session restore, Code Mode / git footer, music and
 * update wiring. They pin the user-visible behaviour so the component can be
 * decomposed into hooks/components without changing what the app does.
 *
 * Real: App, TabBar, Toolbar, StatusBar, UpdateBanner and all state logic.
 * Stubbed: TerminalView (xterm cannot run in jsdom) and the lazy modals.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import { registry } from "./helpers/appStubs";

vi.mock("../components/TerminalView", async () => {
  const s = await import("./helpers/appStubs");
  return { TerminalView: s.TerminalViewStub };
});
vi.mock("../components/CommandPalette", async () => {
  const s = await import("./helpers/appStubs");
  return { CommandPalette: s.makeModalStub("palette", "isOpen") };
});
vi.mock("../components/SettingsModal", async () => {
  const s = await import("./helpers/appStubs");
  return { SettingsModal: s.makeModalStub("settings", "isOpen") };
});
vi.mock("../components/AiCliPanel", async () => {
  const s = await import("./helpers/appStubs");
  return { AiCliPanel: s.makeModalStub("aiCli", "isOpen") };
});
vi.mock("../components/DiagnosticsModal", async () => {
  const s = await import("./helpers/appStubs");
  return { DiagnosticsModal: s.makeModalStub("diagnostics", "isOpen") };
});
vi.mock("../components/DependencySetupModal", async () => {
  const s = await import("./helpers/appStubs");
  return { DependencySetupModal: s.makeModalStub("dependencies", "isOpen") };
});
vi.mock("../components/WorkspaceModal", async () => {
  const s = await import("./helpers/appStubs");
  return { WorkspaceModal: s.makeModalStub("workspace", "isOpen") };
});
vi.mock("../components/GitStatusModal", async () => {
  const s = await import("./helpers/appStubs");
  return { GitStatusModal: s.makeModalStub("gitStatus", null) };
});
vi.mock("../components/GitChangesModal", async () => {
  const s = await import("./helpers/appStubs");
  return { GitChangesModal: s.makeModalStub("gitChanges", null) };
});
vi.mock("../components/MusicPlayer/MusicPanel", async () => {
  const s = await import("./helpers/appStubs");
  return { MusicPanel: s.makeModalStub("music", "open") };
});

vi.mock("../services/projectService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/projectService")>();
  return {
    ...actual,
    getGitInfoCached: vi.fn(async () => ({
      branch: "main",
      dirty: true,
      ahead_behind: null,
      repo_root: "/work/proj",
      error: null,
    })),
    runGitAction: vi.fn(async () => "## main"),
  };
});
vi.mock("../services/updateService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/updateService")>();
  return {
    ...actual,
    getAppVersion: vi.fn(async () => "1.0.0"),
    shouldAutoCheck: () => false,
    checkForUpdates: vi.fn(async () => ({
      updateAvailable: true,
      currentVersion: "1.0.0",
      latestVersion: "2.0.0",
      releaseUrl: "https://example.test/release",
      releaseName: "v2",
      releaseAuthor: null,
      selectedAsset: null,
      selectedAssetLabel: null,
      error: null,
    })),
  };
});
vi.mock("../services/cacheJanitor", () => ({ runCacheJanitor: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (event: unknown) => void) => {
    const s = await import("./helpers/appStubs");
    s.registry.listeners[name] = cb;
    return () => {
      delete s.registry.listeners[name];
    };
  }),
}));

import App from "../App";
import { MAX_PANES_PER_TAB } from "../services/paneLayout";
import { SettingsService } from "../services/settingsService";
import { runCacheJanitor } from "../services/cacheJanitor";
import { checkForUpdates } from "../services/updateService";
import { runGitAction } from "../services/projectService";
import { PtyService } from "../services/ptyService";

const LAYOUT_KEY = "terminal_tab_layout_v1";
/** A running-work report (`services/runningWork.ts`) in which `running` have a command running. */
const work = (running: string[], unknown: string[] = []) => ({
  sessions: running.length + unknown.length,
  running,
  unknown,
});

let container: HTMLDivElement;
let root: Root;

/** Let lazy chunks, promise chains and zero-delay timers settle. */
async function flush() {
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((r) => setTimeout(r, 0));
    await Promise.resolve();
  });
}

async function mount() {
  await act(async () => {
    root.render(<App />);
  });
  await flush();
}

interface Mods {
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

async function press(code: string, key: string, mods: Mods = { ctrl: true }) {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code,
        key,
        ctrlKey: !!mods.ctrl,
        altKey: !!mods.alt,
        shiftKey: !!mods.shift,
        bubbles: true,
        cancelable: true,
      })
    );
  });
}

const newTabKey = () => press("KeyT", "t", { ctrl: true });
const splitVerticalKey = () => press("Equal", "+", { alt: true, shift: true });
const splitHorizontalKey = () => press("Minus", "_", { alt: true, shift: true });

const tabEls = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
const tabTitles = () => tabEls().map((el) => el.getAttribute("aria-label")!.split(", ")[0]);
const activeTitle = () =>
  container.querySelector(".tab-item.active")?.getAttribute("aria-label")?.split(", ")[0];
const terminalsIn = (tabIndex: number) => {
  const tabContent = container.querySelectorAll(".tab-content")[tabIndex];
  return [...tabContent.querySelectorAll<HTMLElement>('[data-testid="terminal"]')].map(
    (el) => el.dataset.session!
  );
};
const paneId = (tabIndex: number, paneIndex = 0) => terminalsIn(tabIndex)[paneIndex];
const activeTabContent = () =>
  [...container.querySelectorAll<HTMLElement>(".tab-content")].find(
    (el) => el.style.display === "block"
  )!;
const banner = (label: string) => container.querySelector(`[aria-label="${label}"]`);
const modal = (name: string) => registry.modals[name]!;
/** The layout is written after a short quiet period (and on hide/unmount): let it pass. */
const layoutSaved = () => act(async () => void (await new Promise((r) => setTimeout(r, 650))));
const persistedTitles = () =>
  (JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "[]") as Array<{ title: string }>).map(
    (t) => t.title
  );

/** Folder the active pane resolves to, read through the changes review (undefined when none). */
async function activeDir() {
  await runAction("review-changes");
  const dir = container.querySelector('[data-testid="gitChanges"]')
    ? modal("gitChanges").dir
    : undefined;
  if (dir) await act(async () => modal("gitChanges").onClose());
  return dir as string | undefined;
}

async function resolveCwd(id: string, cwd: string) {
  await act(async () => {
    registry.panes.get(id)!.onCwdResolved(cwd);
  });
  await flush();
}

async function exitPane(id: string, code = 0) {
  await act(async () => {
    registry.panes.get(id)!.onExit(code);
  });
  await flush();
}

async function runAction(id: string) {
  const action = (modal("palette").actions as Array<{ id: string; perform: () => unknown }>).find(
    (a) => a.id === id
  )!;
  await act(async () => {
    await action.perform();
  });
  await flush();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  registry.reset();
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => {
    root.unmount();
  });
  container.remove();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.documentElement.removeAttribute("data-theme");
});

describe("App shell: tabs", () => {
  it("starts with one connecting tab, one visible pane", async () => {
    await mount();
    expect(tabTitles()).toEqual(["Terminal 1"]);
    expect(activeTitle()).toBe("Terminal 1");
    expect(terminalsIn(0)).toHaveLength(1);
    expect(registry.panes.get(paneId(0))!.visible).toBe(true);
    expect(tabEls()[0].getAttribute("aria-label")).toBe("Terminal 1, connecting");
  });

  it("Ctrl+T opens a new tab, activates it, and hides the previous tab's content", async () => {
    await mount();
    await newTabKey();
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
    expect(activeTitle()).toBe("Terminal 2");
    expect(registry.panes.get(paneId(0))!.visible).toBe(false);
    expect(registry.panes.get(paneId(1))!.visible).toBe(true);
  });

  it("numbers new tabs without reusing a live title", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2", "Terminal 3"]);
    // Close the middle one, then open another: "Terminal 3" is taken.
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="Close Terminal 2"]')!.click();
    });
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 3"]);
    await newTabKey();
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 3", "Terminal 4"]);
  });

  it("the toolbar's + button opens a tab too", async () => {
    await mount();
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="New terminal tab"]')!.click();
    });
    expect(tabTitles()).toHaveLength(2);
  });

  it("closing the active tab activates the last remaining one; the last tab never closes in browser mode", async () => {
    await mount();
    await newTabKey();
    await press("KeyW", "w", { ctrl: true, shift: true });
    expect(tabTitles()).toEqual(["Terminal 1"]);
    expect(activeTitle()).toBe("Terminal 1");
    await press("KeyW", "w", { ctrl: true, shift: true });
    await flush();
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });

  it("next/prev tab shortcuts wrap around", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    expect(activeTitle()).toBe("Terminal 3");
    await press("Tab", "Tab", { ctrl: true });
    expect(activeTitle()).toBe("Terminal 1");
    await press("Tab", "Tab", { ctrl: true, shift: true });
    expect(activeTitle()).toBe("Terminal 3");
  });

  it("Ctrl+1..9 jump to a tab; Ctrl+9 jumps to the last", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    await press("Digit1", "1");
    expect(activeTitle()).toBe("Terminal 1");
    await press("Digit2", "2");
    expect(activeTitle()).toBe("Terminal 2");
    await press("Digit9", "9");
    expect(activeTitle()).toBe("Terminal 3");
    // Out of range index is ignored.
    await press("Digit7", "7");
    expect(activeTitle()).toBe("Terminal 3");
  });

  it("renames a tab through the palette action and the rename dialog", async () => {
    await mount();
    await runAction("rename-session");
    const input = container.querySelector<HTMLInputElement>("#rename-session-input")!;
    expect(input.value).toBe("Terminal 1");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "  Build  ");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container
        .querySelector("form")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(tabTitles()).toEqual(["Build"]);
    expect(container.querySelector("#rename-session-input")).toBeNull();
  });

  it("reorders a tab from its context menu and persists the order", async () => {
    await mount();
    await newTabKey();
    await act(async () => {
      tabEls()[0].dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })
      );
    });
    const moveRight = [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (b) => b.textContent === "Move right"
    )!;
    await act(async () => moveRight.click());
    expect(tabTitles()).toEqual(["Terminal 2", "Terminal 1"]);
    await layoutSaved();
    expect(persistedTitles()).toEqual(["Terminal 2", "Terminal 1"]);
  });

  it("sets a tab color from its context menu", async () => {
    await mount();
    await act(async () => {
      tabEls()[0].dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })
      );
    });
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label^="Tab color "]')!.click();
    });
    expect(tabEls()[0].classList.contains("has-color")).toBe(true);
  });
});

describe("App shell: panes", () => {
  it("Alt+Shift+= splits side by side with a draggable divider; Alt+Shift+W closes the pane", async () => {
    await mount();
    await splitVerticalKey();
    expect(terminalsIn(0)).toHaveLength(2);
    const dividers = container.querySelectorAll(".pane-divider");
    expect(dividers).toHaveLength(1);
    expect(dividers[0].classList.contains("pane-divider-vertical")).toBe(true);
    await press("KeyW", "W", { alt: true, shift: true });
    expect(terminalsIn(0)).toHaveLength(1);
    expect(container.querySelectorAll(".pane-divider")).toHaveLength(0);
  });

  it("Alt+Shift+- splits stacked; the new pane inherits the active pane's cwd", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    await splitHorizontalKey();
    const [first, second] = terminalsIn(0);
    expect(container.querySelector(".pane-divider-horizontal")).not.toBeNull();
    expect(registry.panes.get(first)!.cwd).toBe("/work/proj");
    expect(registry.panes.get(second)!.cwd).toBe("/work/proj");
  });

  it("existing panes keep their ids (no remount) when a split is added", async () => {
    await mount();
    const original = paneId(0);
    await splitVerticalKey();
    expect(terminalsIn(0)).toContain(original);
  });

  it("clicking a pane makes it active", async () => {
    await mount();
    await splitVerticalKey();
    const panes = [...activeTabContent().querySelectorAll<HTMLElement>(".pane-grid-pane")];
    expect(panes.filter((p) => p.classList.contains("active-pane"))).toHaveLength(1);
    const inactive = panes.find((p) => !p.classList.contains("active-pane"))!;
    await act(async () => {
      inactive.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    });
    expect(inactive.classList.contains("active-pane")).toBe(true);
  });

  it("Alt+Shift+] / [ cycle the active pane forward and back", async () => {
    await mount();
    await splitVerticalKey();
    const panes = () => [...activeTabContent().querySelectorAll<HTMLElement>(".pane-grid-pane")];
    const active = () => panes().findIndex((p) => p.classList.contains("active-pane"));
    const before = active();
    await press("BracketRight", "}", { alt: true, shift: true });
    expect(active()).not.toBe(before);
    await press("BracketLeft", "{", { alt: true, shift: true });
    expect(active()).toBe(before);
  });

  it("refuses splits past the pane limit and explains why, then auto-dismisses the notice", async () => {
    vi.useFakeTimers();
    await mount();
    for (let i = 0; i < MAX_PANES_PER_TAB + 2; i++) {
      await (i % 2 ? splitHorizontalKey() : splitVerticalKey());
    }
    expect(terminalsIn(0).length).toBeLessThanOrEqual(MAX_PANES_PER_TAB);
    expect(banner("Pane split unavailable")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(banner("Pane split unavailable")).toBeNull();
  });

  it("a divider drag resizes the split ratio", async () => {
    await mount();
    await splitVerticalKey();
    const container0 = activeTabContent().querySelector<HTMLElement>(".pane-grid")!;
    container0.getBoundingClientRect = () =>
      ({
        width: 1000,
        height: 500,
        left: 0,
        top: 0,
        right: 1000,
        bottom: 500,
        x: 0,
        y: 0,
      }) as DOMRect;
    const divider = container.querySelector<HTMLElement>(".pane-divider")!;
    const leftBefore = divider.style.left;
    await act(async () => {
      divider.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, cancelable: true, clientX: 500 })
      );
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent("pointermove", { clientX: 600 }));
    });
    await act(async () => {
      window.dispatchEvent(new MouseEvent("pointerup"));
    });
    expect(container.querySelector<HTMLElement>(".pane-divider")!.style.left).not.toBe(leftBefore);
    expect(
      parseFloat(container.querySelector<HTMLElement>(".pane-divider")!.style.left)
    ).toBeCloseTo(60, 0);
  });
});

describe("App shell: shell exit and crash-loop guards", () => {
  /** Lets the shell run past the instant-death window before it exits. */
  async function exitAfterAMinute(id: string, code: number) {
    const realNow = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(realNow + 60_000);
    try {
      await exitPane(id, code);
    } finally {
      clock.mockRestore();
    }
  }
  const exitBar = () => container.querySelector(".pane-exit-bar");
  const exitBarButton = (label: string) =>
    [...(exitBar()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label)!;

  it("a failed shell keeps its pane, with the exit code, Restart and Close (FUNC-09)", async () => {
    await mount();
    await newTabKey();
    await exitAfterAMinute(paneId(1), 127);
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
    expect(exitBar()?.getAttribute("aria-label")).toBe("Shell exited with code 127");
    expect(registry.panes.has(paneId(1))).toBe(true); // the terminal (and its output) stays
  });

  it("Restart on the exit bar starts a new shell in the same pane", async () => {
    await mount();
    await newTabKey();
    const id = paneId(1);
    await exitAfterAMinute(id, 1);
    await act(async () => exitBarButton("Restart").click());
    expect(exitBar()).toBeNull();
    expect(registry.panes.get(id)!.resetKey).toBe(1);
    expect(tabEls()[1].getAttribute("aria-label")).toBe("Terminal 2, connecting");
  });

  it("Close on the exit bar removes the pane", async () => {
    await mount();
    await newTabKey();
    await exitAfterAMinute(paneId(1), 1);
    await act(async () => exitBarButton("Close").click());
    expect(tabTitles()).toEqual(["Terminal 1"]);
    expect(exitBar()).toBeNull();
  });

  it("a clean exit still closes the pane with no exit bar", async () => {
    await mount();
    await newTabKey();
    await exitAfterAMinute(paneId(1), 0);
    expect(tabTitles()).toEqual(["Terminal 1"]);
    expect(exitBar()).toBeNull();
  });

  it("exiting one pane of a split closes only that pane", async () => {
    await mount();
    await splitVerticalKey();
    const [first, second] = terminalsIn(0);
    await exitPane(second, 0);
    expect(terminalsIn(0)).toEqual([first]);
  });

  it("exiting a tab's only pane closes the tab and activates its left neighbour", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    await exitPane(paneId(2), 0);
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
    expect(activeTitle()).toBe("Terminal 2");
  });

  it("a stale repeat exit for an already-removed pane is ignored", async () => {
    await mount();
    await newTabKey();
    const gone = paneId(1);
    const handler = registry.panes.get(gone)!.onExit;
    await exitPane(gone, 0);
    await act(async () => handler(0));
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });

  it("a clean exit of the last pane recycles a fresh tab in browser mode", async () => {
    await mount();
    const old = paneId(0);
    await exitPane(old, 0);
    expect(tabTitles()).toEqual(["Terminal 1"]);
    expect(paneId(0)).not.toBe(old);
    expect(banner("Shell keeps exiting")).toBeNull();
  });

  it("an instant failure of the only shell parks the tab with an actionable banner", async () => {
    await mount();
    await exitPane(paneId(0), 1);
    const alert = banner("Shell keeps exiting");
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("Shell exited right after opening");
    expect(tabEls()[0].getAttribute("aria-label")).toBe("Terminal 1, error");
    expect(modal("diagnostics").lastError).toContain("Shell exited right after opening");
  });

  it("three failed exits within 10 s park the third tab; Retry respawns that pane in place", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    await newTabKey();
    const ids = [paneId(3), paneId(2), paneId(1)];
    const parked = ids[2];
    for (const id of ids) await exitPane(id, 1);
    const alert = banner("Shell keeps exiting");
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain("3 times in 10 s");
    // The first two failures keep their panes open with the exit code (FUNC-09); the third
    // trips the crash-loop guard instead.
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2", "Terminal 3", "Terminal 4"]);
    expect(container.querySelectorAll('[aria-label="Shell exited with code 1"]')).toHaveLength(2);
    expect(tabEls()[1].getAttribute("aria-label")).toBe("Terminal 2, error");
    expect(registry.panes.get(parked)!.resetKey).toBe(0);

    const retry = [...alert!.querySelectorAll("button")].find((b) => b.textContent === "Retry")!;
    await act(async () => retry.click());
    expect(banner("Shell keeps exiting")).toBeNull();
    expect(registry.panes.get(parked)!.resetKey).toBe(1);
    // Connecting, shown as "not started" because Terminal 4 (kept with its exit bar) is still in
    // front: a tab that is not on screen starts its shell when it is opened.
    expect(tabEls()[1].getAttribute("aria-label")).toBe("Terminal 2, not started");
    expect(modal("diagnostics").lastError).toBeNull();
  });

  it("the fault banner's Open Settings button opens preferences and Dismiss hides it", async () => {
    await mount();
    await exitPane(paneId(0), 1);
    const buttons = [...banner("Shell keeps exiting")!.querySelectorAll("button")];
    await act(async () => buttons.find((b) => b.textContent === "Open Settings")!.click());
    expect(modal("settings").isOpen).toBe(true);
    await act(async () => buttons.find((b) => b.textContent === "Dismiss")!.click());
    expect(banner("Shell keeps exiting")).toBeNull();
  });

  it("pane status reports from the terminal flow into the tab strip and diagnostics", async () => {
    await mount();
    const id = paneId(0);
    await act(async () => registry.panes.get(id)!.onSessionStatusChange("connected"));
    expect(tabEls()[0].getAttribute("aria-label")).toBe("Terminal 1, connected");
    await act(async () => registry.panes.get(id)!.onSessionStatusChange("error", "spawn failed"));
    expect(tabEls()[0].getAttribute("aria-label")).toBe("Terminal 1, error");
    expect(modal("diagnostics").lastError).toBe("spawn failed");
  });
});

describe("App shell: session persistence", () => {
  const previous = [
    { title: "Alpha", cwd: "/a" },
    { title: "Beta", cwd: "/b" },
  ];

  it("persists tab titles on change", async () => {
    await mount();
    await newTabKey();
    await layoutSaved();
    expect(persistedTitles()).toEqual(["Terminal 1", "Terminal 2"]);
  });

  it("offers a previous session via a banner without overwriting it", async () => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(previous));
    await mount();
    const bar = banner("Restore previous session")!;
    expect(bar.textContent).toContain("Previous session found (2 tabs)");
    expect(tabTitles()).toEqual(["Terminal 1"]);
    expect(persistedTitles()).toEqual(["Alpha", "Beta"]);
  });

  it("Load session replaces the starter tab with the saved tabs", async () => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(previous));
    await mount();
    const load = [...banner("Restore previous session")!.querySelectorAll("button")].find(
      (b) => b.textContent === "Load session"
    )!;
    await act(async () => load.click());
    expect(tabTitles()).toEqual(["Alpha", "Beta"]);
    expect(activeTitle()).toBe("Alpha");
    expect(banner("Restore previous session")).toBeNull();
    expect(registry.panes.get(paneId(0))!.cwd).toBe("/a");
  });

  it("Start fresh dismisses the offer and resumes persisting the live tabs", async () => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(previous));
    await mount();
    const fresh = [...banner("Restore previous session")!.querySelectorAll("button")].find(
      (b) => b.textContent === "Start fresh"
    )!;
    await act(async () => fresh.click());
    expect(banner("Restore previous session")).toBeNull();
    expect(tabTitles()).toEqual(["Terminal 1"]);
    await layoutSaved();
    expect(persistedTitles()).toEqual(["Terminal 1"]);
  });

  it("persists split structure (pane cwd + nested layout) for multi-pane tabs", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    await splitVerticalKey();
    await layoutSaved();
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY)!);
    expect(saved[0].panes).toHaveLength(2);
    expect(saved[0].layout).toBeTruthy();
  });

  it("loads a named workspace: tabs replaced, first cwd adopted", async () => {
    await mount();
    await act(async () => {
      modal("workspace").onLoadWorkspace({
        id: "w1",
        name: "W",
        createdAt: 1,
        updatedAt: 1,
        tabs: [
          { title: "One", cwd: "/w/one" },
          { title: "Two", cwd: "/w/two" },
        ],
      });
    });
    expect(tabTitles()).toEqual(["One", "Two"]);
    expect(await activeDir()).toBe("/w/one");
    expect(modal("workspace").currentTabs).toHaveLength(2);
  });

  it("ignores an empty workspace", async () => {
    await mount();
    await act(async () => {
      modal("workspace").onLoadWorkspace({
        id: "w",
        name: "W",
        createdAt: 1,
        updatedAt: 1,
        tabs: [],
      });
    });
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });
});

describe("App shell: working directory, git and Code Mode footer", () => {
  it("shows the git branch of the resolved cwd in the footer, and no path", async () => {
    await mount();
    expect(container.querySelector('[aria-label^="Git branch"]')).toBeNull();
    await resolveCwd(paneId(0), "/work/proj");
    expect(container.querySelector(".status-dir")).toBeNull();
    expect(
      container.querySelector('[aria-label^="Git branch main"]')!.getAttribute("aria-label")
    ).toContain("Git branch main, uncommitted changes");
  });

  it("is a no-op when the same directory is reported in another textual form", async () => {
    await mount();
    await resolveCwd(paneId(0), "C:\\work\\proj");
    const before = localStorage.getItem(LAYOUT_KEY);
    await resolveCwd(paneId(0), "C:/work/proj");
    expect(localStorage.getItem(LAYOUT_KEY)).toBe(before);
  });

  it("each tab tracks its own directory", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/one");
    await newTabKey();
    await resolveCwd(paneId(1), "/work/two");
    expect(await activeDir()).toBe("/work/two");
    await press("Digit1", "1");
    await flush();
    expect(await activeDir()).toBe("/work/one");
  });

  it("a new tab does not borrow the previous tab's folder before its shell reports one", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/one");
    await newTabKey();
    expect(await activeDir()).toBeUndefined();
  });

  it("opens git status and the changes review for the active directory", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    await runAction("git-status");
    expect(runGitAction).toHaveBeenCalledWith("/work/proj", "status");
    expect(modal("gitStatus").dir).toBe("/work/proj");
    expect(modal("gitStatus").output).toBe("## main");
    await act(async () => modal("gitStatus").onClose());
    expect(container.querySelector('[data-testid="gitStatus"]')).toBeNull();

    await runAction("review-changes");
    expect(modal("gitChanges").dir).toBe("/work/proj");
    await act(async () => modal("gitChanges").onClose());
    expect(container.querySelector('[data-testid="gitChanges"]')).toBeNull();
  });

  it("Ctrl+Shift+G opens the changes review", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    await press("KeyG", "g", { ctrl: true, shift: true });
    expect(modal("gitChanges").dir).toBe("/work/proj");
  });

  it("reports a missing directory instead of opening the review", async () => {
    await mount();
    await runAction("review-changes");
    expect(container.querySelector('[data-testid="gitChanges"]')).toBeNull();
    expect(modal("diagnostics").lastError).toBe(
      "No project directory yet. Open a terminal in a folder first."
    );
  });

  const codeMode = (id: string, project: string | null) =>
    act(async () => {
      registry.panes.get(id)!.onCodeModeChange(project);
    });
  const pill = (label: "Code Mode active" | "Terminal mode") =>
    container.querySelector(`.status-mode-pill[aria-label^="${label}"]`);

  it("Code Mode footer is sticky: pane directory reports never flip the pill", async () => {
    await mount();
    await codeMode(paneId(0), "/work/proj");
    await resolveCwd(paneId(0), "/work/proj/src");
    expect(pill("Code Mode active")).not.toBeNull();
    // The pane moving outside the project (or reporting a transient dir)
    // must NOT auto-flip the pill — only the agent ending does that.
    await resolveCwd(paneId(0), "/elsewhere");
    expect(pill("Code Mode active")).not.toBeNull();
    expect(pill("Terminal mode")).toBeNull();
  });

  it("Code Mode belongs to the terminal that started it, not to every tab", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    await newTabKey(); // tab 2 (pane 1) is active
    await resolveCwd(paneId(1), "/work/other");
    await codeMode(paneId(0), "/work/proj"); // the agent runs in tab 1's shell
    expect(pill("Terminal mode")).not.toBeNull();
    await press("Digit1", "1");
    await flush();
    expect(pill("Code Mode active")).not.toBeNull();
    await press("Digit2", "2");
    await flush();
    expect(pill("Terminal mode")).not.toBeNull();
    expect(pill("Code Mode active")).toBeNull();
  });

  it("the agent ending drops only its own terminal back to Terminal mode", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/one");
    await newTabKey();
    await resolveCwd(paneId(1), "/work/two");
    await codeMode(paneId(0), "/work/one");
    await codeMode(paneId(1), "/work/two");
    expect(pill("Code Mode active")).not.toBeNull(); // pane 1 is active
    await codeMode(paneId(1), null);
    expect(pill("Terminal mode")).not.toBeNull();
    await press("Digit1", "1");
    await flush();
    expect(pill("Code Mode active")).not.toBeNull(); // pane 0 is untouched
  });

  it("a second launch (`kai-open-project`) opens a tab for a new path and focuses an existing one", async () => {
    await mount();
    expect(registry.listeners["kai-open-project"]).toBeTypeOf("function");
    const open = (path: string) =>
      act(async () => {
        registry.listeners["kai-open-project"]({ payload: { path } });
      });
    await open("/proj/x");
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
    expect(registry.panes.get(paneId(1))!.cwd).toBe("/proj/x");
    await press("Digit1", "1");
    expect(activeTitle()).toBe("Terminal 1");
    await open("/proj/x");
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
    expect(activeTitle()).toBe("Terminal 2");
    await open("   ");
    expect(tabTitles()).toHaveLength(2);
  });

  it("the footer refresh button re-probes git for the active pane", async () => {
    const { getGitInfoCached } = await import("../services/projectService");
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    vi.mocked(getGitInfoCached).mockClear();
    await act(async () => {
      container.querySelector<HTMLElement>('[aria-label="Refresh git status"]')!.click();
    });
    await flush();
    expect(getGitInfoCached).toHaveBeenCalledWith("/work/proj");
  });
});

describe("App shell: new-tab focus handoff and auto-repeat guard", () => {
  /** Let the focus helper's rAF (+ bounded retry) run. */
  async function settleFocus() {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    await flush();
  }

  it("a repeated (held) new-tab keydown never opens extra tabs", async () => {
    await mount();
    await press("KeyT", "t", { ctrl: true, shift: true });
    expect(tabTitles()).toHaveLength(2);
    // OS auto-repeat re-fires the same keydown while the combo is held.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          code: "KeyT",
          key: "t",
          ctrlKey: true,
          shiftKey: true,
          repeat: true,
          bubbles: true,
          cancelable: true,
        })
      );
    });
    await flush();
    expect(tabTitles()).toHaveLength(2);
  });

  it("a held tab-cycle shortcut keeps cycling while one-shot actions do not repeat", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    expect(activeTitle()).toBe("Terminal 3");
    const prevTab = (repeat: boolean) =>
      act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            code: "Tab",
            key: "Tab",
            ctrlKey: true,
            shiftKey: true,
            repeat,
            bubbles: true,
            cancelable: true,
          })
        );
      });
    await prevTab(false);
    expect(activeTitle()).toBe("Terminal 2");
    await prevTab(true);
    expect(activeTitle()).toBe("Terminal 1");
  });

  it("opening a tab via the + button focuses the new terminal", async () => {
    await mount();
    registry.refCalls.length = 0;
    await act(async () => {
      (container.querySelector(".tab-add-btn") as HTMLButtonElement).click();
    });
    await settleFocus();
    expect(tabTitles()).toHaveLength(2);
    // The NEW pane's terminal took focus, so Space/Enter the user types next
    // reach the shell instead of re-activating the focused + button (which
    // used to open yet another tab).
    expect(registry.refCalls).toContain(`${paneId(1)}:focus`);
  });

  it("closing a pane hands keyboard focus to the pane that is left (FUNC-10)", async () => {
    await mount();
    await splitVerticalKey();
    await settleFocus(); // the split's own focus hand-off is done
    const [first] = terminalsIn(0);
    registry.refCalls.length = 0;
    await press("KeyW", "W", { alt: true, shift: true });
    await settleFocus();
    expect(terminalsIn(0)).toEqual([first]);
    // The closed pane's input is gone; without this, typing went nowhere until a click.
    expect(registry.refCalls).toContain(`${first}:focus`);
  });

  it("a session exit hands keyboard focus to the now-active terminal", async () => {
    await mount();
    await press("KeyT", "t", { ctrl: true, shift: true });
    await flush();
    registry.refCalls.length = 0;
    await exitPane(paneId(1), 0);
    await settleFocus();
    expect(tabTitles()).toHaveLength(1);
    expect(registry.refCalls).toContain(`${paneId(0)}:focus`);
  });
});

describe("App shell: settings, themes and terminal actions", () => {
  it("Ctrl+, toggles preferences", async () => {
    await mount();
    expect(modal("settings").isOpen).toBe(false);
    await press("Comma", ",", { ctrl: true });
    expect(modal("settings").isOpen).toBe(true);
    await press("Comma", ",", { ctrl: true });
    expect(modal("settings").isOpen).toBe(false);
  });

  it("Ctrl+Shift+P toggles the command palette and exposes every action", async () => {
    await mount();
    await press("KeyP", "p", { ctrl: true, shift: true });
    expect(modal("palette").isOpen).toBe(true);
    const actions = modal("palette").actions as Array<{ id: string; shortcut?: string }>;
    expect(actions.map((a) => a.id)).toEqual([
      "new-tab",
      "new-window",
      "move-tab-to-new-window",
      "merge-all-windows",
      "next-tab",
      "prev-tab",
      "next-pane",
      "prev-pane",
      "manage-workspaces",
      "split-horizontal",
      "split-vertical",
      "close-pane",
      "toggle-music",
      "music-play-pause",
      "music-previous",
      "music-next",
      "music-mute",
      "rename-session",
      "open-editor",
      "git-status",
      "review-changes",
      "check-updates",
      "close-tab",
      "search-terminal",
      "copy-selection",
      "paste-clipboard",
      "clear-terminal",
      "ai-cli",
      "diagnostics",
      "dependencies",
      "keyboard-shortcuts",
      "open-settings",
    ]);
    expect(actions.find((a) => a.id === "new-tab")!.shortcut).toBe("Ctrl+Shift+T");
    expect(actions.find((a) => a.id === "split-vertical")!.shortcut).toBe("Alt+Shift+=");
    expect(actions.find((a) => a.id === "next-tab")!.shortcut).toBe("Ctrl+Tab");
    expect(actions.find((a) => a.id === "open-settings")!.shortcut).toBe("Ctrl+,");
    expect(actions.find((a) => a.id === "review-changes")!.shortcut).toBe("Ctrl+Shift+G");
    expect(actions.find((a) => a.id === "new-window")!.shortcut).toBe("Ctrl+Shift+N");
    // Every music action in the palette shows the key that does the same thing.
    expect(actions.find((a) => a.id === "toggle-music")!.shortcut).toBe("Ctrl+Shift+M");
    expect(actions.find((a) => a.id === "music-play-pause")!.shortcut).toBe("Ctrl+Shift+Space");
    expect(actions.find((a) => a.id === "music-previous")!.shortcut).toBe("Ctrl+Shift+,");
    expect(actions.find((a) => a.id === "music-next")!.shortcut).toBe("Ctrl+Shift+.");
    expect(actions.find((a) => a.id === "music-mute")!.shortcut).toBe("Ctrl+Shift+0");
  });

  it("palette hints for copy, paste and clear show the defaults, and follow the user's remapped keys", async () => {
    await mount();
    const defaults = modal("palette").actions as Array<{ id: string; shortcut?: string }>;
    const hint = (id: string) => defaults.find((a) => a.id === id)!.shortcut;
    expect(hint("copy-selection")).toBe("Ctrl+Shift+C");
    expect(hint("paste-clipboard")).toBe("Ctrl+Shift+V");
    expect(hint("clear-terminal")).toBe("Ctrl+Shift+K");
  });

  it("palette copy/paste hints reflect a remapped terminal key", async () => {
    localStorage.setItem(
      "kai_user_settings",
      JSON.stringify({ fixedKeybindings: { copy: "Ctrl+Alt+Y", paste: "Ctrl+Alt+P" }, version: 1 })
    );
    await mount();
    const actions = modal("palette").actions as Array<{ id: string; shortcut?: string }>;
    const hint = (id: string) => actions.find((a) => a.id === id)!.shortcut;
    expect(hint("copy-selection")).toBe("Ctrl+Alt+Y");
    expect(hint("paste-clipboard")).toBe("Ctrl+Alt+P");
  });

  it("palette actions drive tabs, panes and modals", async () => {
    await mount();
    await runAction("new-tab");
    expect(tabTitles()).toHaveLength(2);
    await runAction("prev-tab");
    expect(activeTitle()).toBe("Terminal 1");
    await runAction("next-tab");
    expect(activeTitle()).toBe("Terminal 2");
    await runAction("split-vertical");
    expect(terminalsIn(1)).toHaveLength(2);
    await runAction("close-pane");
    expect(terminalsIn(1)).toHaveLength(1);
    await runAction("manage-workspaces");
    expect(modal("workspace").isOpen).toBe(true);
    await runAction("diagnostics");
    expect(modal("diagnostics").isOpen).toBe(true);
    await runAction("open-settings");
    expect(modal("settings").isOpen).toBe(true);
    await runAction("close-tab");
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });

  it("search / clear target the active pane's terminal", async () => {
    await mount();
    await newTabKey();
    const active = paneId(1);
    registry.refCalls.length = 0;
    await press("KeyF", "f", { ctrl: true, shift: true });
    await runAction("clear-terminal");
    // New-tab now also focuses the new terminal (rAF-scheduled), so focus
    // entries are expected noise around the asserted imperative calls.
    expect(registry.refCalls.filter((c) => !c.endsWith(":focus"))).toEqual([
      `${active}:toggleSearch`,
      `${active}:clear`,
    ]);
  });

  it("the palette's paste and copy actions reach the active terminal", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: vi.fn(async () => "echo hi") },
      configurable: true,
    });
    await mount();
    registry.refCalls.length = 0;
    await runAction("paste-clipboard");
    expect(registry.refCalls).toContain(`${paneId(0)}:paste:echo hi`);
    await runAction("copy-selection");
    expect(registry.refCalls).toContain(`${paneId(0)}:copy`);
  });

  it("Ctrl+= / Ctrl+- / Ctrl+0 zoom the terminal font for the session", async () => {
    await mount();
    const size = () => registry.panes.get(paneId(0))!.settings.fontSize as number;
    const base = size();
    await press("Equal", "=", { ctrl: true });
    expect(size()).toBe(base + 1);
    await press("Minus", "-", { ctrl: true });
    await press("Minus", "-", { ctrl: true });
    expect(size()).toBe(base - 1);
    await press("Digit0", "0", { ctrl: true });
    expect(size()).toBe(base);
  });

  it("applies the theme to the document, body, color-scheme and theme-color meta", async () => {
    const meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "#000000");
    document.head.appendChild(meta);
    await mount();
    expect(document.documentElement.getAttribute("data-theme")).toBe("kai-dark");
    await act(async () => {
      modal("settings").onSaveSettings({ ...modal("settings").settings, theme: "rose-pine" });
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("rose-pine");
    expect(document.body.getAttribute("data-theme")).toBe("rose-pine");
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(meta.getAttribute("content")).toBe(SettingsService.getThemeCanvasColor("rose-pine"));
    expect(container.querySelector(".app-layout")!.getAttribute("data-theme")).toBe("rose-pine");
  });

  it("switching the default shell in settings selects it for new sessions", async () => {
    await mount();
    expect(modal("settings").shells.map((s: { id: string }) => s.id)).toEqual(["bash", "zsh"]);
    await act(async () => {
      modal("settings").onSaveSettings({ ...modal("settings").settings, defaultShellId: "zsh" });
    });
    await newTabKey();
    expect(registry.panes.get(paneId(1))!.selectedShell.id).toBe("zsh");
  });

  it("the + ▾ menu opens a tab with the chosen shell and keeps it as the default", async () => {
    await mount();
    const chevron = container.querySelector<HTMLElement>(
      '[aria-label="Choose shell for new tab"]'
    )!;
    await act(async () => chevron.click());
    const menu = container.querySelector('[role="menu"][aria-label="New tab with shell"]')!;
    const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitemradio"]')];
    expect(items).toHaveLength(2);
    expect(items.map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false"]);
    await act(async () => items[1].click());
    await flush();
    expect(tabTitles()).toHaveLength(2);
    expect(registry.panes.get(paneId(1))!.selectedShell.id).toBe("zsh");
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it("the old toolbar row is gone; the header offers search, AI, settings and more", async () => {
    await mount();
    expect(container.querySelector(".terminal-toolbar")).toBeNull();
    expect(container.querySelector('select[aria-label="Select shell profile"]')).toBeNull();
    for (const label of [
      "Open command palette",
      "Open AI CLI providers",
      "Open settings",
      "More actions",
    ]) {
      expect(container.querySelector(`.tab-bar [aria-label^="${label}"]`), label).not.toBeNull();
    }
  });

  it("the header search box opens the palette and the more menu runs its actions", async () => {
    await mount();
    expect(modal("palette").isOpen).toBe(false);
    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label="Open command palette"]')!.click()
    );
    expect(modal("palette").isOpen).toBe(true);

    await act(async () =>
      container.querySelector<HTMLElement>('[aria-label^="More actions"]')!.click()
    );
    const item = (name: string) =>
      [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((i) =>
        i.textContent?.includes(name)
      )!;
    expect(item("Workspaces")).toBeDefined();
    await act(async () => item("Diagnostics").click());
    await flush();
    expect(modal("diagnostics").isOpen).toBe(true);
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it("the status bar shows the app version and a check-for-updates button", async () => {
    await mount();
    expect(container.querySelector(".status-version")!.textContent).toBe("v1.0.0");
    expect(container.querySelector('.status-bar [aria-label="Check for updates"]')).not.toBeNull();
  });

  it("a custom shell path overrides the profile for all panes", async () => {
    await mount();
    await act(async () => {
      modal("settings").onSaveSettings({
        ...modal("settings").settings,
        customShellPath: "/opt/fish",
      });
    });
    const shell = registry.panes.get(paneId(0))!.selectedShell;
    expect(shell.path).toBe("/opt/fish");
    expect(shell.name).toContain("(custom)");
  });
});

describe("App shell: AI CLI, music and updates", () => {
  it("opens the AI providers panel for the active pane's directory and launches a tab from it", async () => {
    await mount();
    await resolveCwd(paneId(0), "/work/proj");
    await runAction("ai-cli");
    expect(modal("aiCli").isOpen).toBe(true);
    expect(modal("aiCli").projectDir).toBe("/work/proj");
    await act(async () => modal("aiCli").onLaunchInTerminal("/x/y"));
    expect(tabTitles()).toHaveLength(2);
    expect(registry.panes.get(paneId(1))!.cwd).toBe("/x/y");
    expect(modal("aiCli").isOpen).toBe(false);
  });

  it("opens the dependency setup, whose Install opens a titled tab that types the command", async () => {
    await mount();
    await runAction("dependencies");
    expect(modal("dependencies").isOpen).toBe(true);
    const report = {
      platform: "linux",
      package_manager: "apt",
      flatpak: false,
      items: [],
      notes: [],
    };
    await act(async () =>
      modal("dependencies").onRunInTerminal("sudo apt-get install -y git", "Install Git", report)
    );
    expect(tabTitles()).toEqual(["Terminal 1", "Install Git"]);
    const pane = registry.panes.get(paneId(1))!;
    expect(pane.initialCommand).toBe("sudo apt-get install -y git");
    // A POSIX default shell is kept for the install.
    expect(pane.selectedShell.id).toBe("bash");
    // An ordinary new tab types nothing.
    expect(registry.panes.get(paneId(0))!.initialCommand).toBeUndefined();
  });

  it("the music toggle mounts the player, enables it in settings and relays playback state to the footer", async () => {
    await mount();
    expect(registry.modals.music).toBeUndefined();
    await press("KeyM", "M", { ctrl: true, shift: true });
    expect(modal("music").open).toBe(true);
    expect(modal("settings").settings.showMusicPlayer).toBe(true);
    // Enabling the player must survive a restart, not just this session.
    expect(JSON.parse(localStorage.getItem("kai_user_settings") ?? "{}").showMusicPlayer).toBe(
      true
    );

    await act(async () => {
      modal("music").onTrackChange({ title: "Lo-fi", videoId: "abc123" }, true);
    });
    expect(container.querySelector(".music-mini-title")!.textContent).toBe("Lo-fi");
    expect(container.querySelector('[aria-label="Pause music"]')).not.toBeNull();
    await act(async () => modal("music").onProgressChange(42));
    expect(container.querySelector<HTMLElement>(".music-mini-progress i")!.style.width).toBe("42%");
    // Between whole percents the player broadcasts the exact position and the
    // footer bar follows it without waiting for the next whole number.
    await act(async () => {
      window.dispatchEvent(new CustomEvent("kai-music-progress", { detail: 42.6 }));
    });
    expect(container.querySelector<HTMLElement>(".music-mini-progress i")!.style.width).toBe(
      "42.6%"
    );
    await act(async () => modal("music").onMutedChange(true));
    expect(container.querySelector('[aria-label="Unmute music"]')).not.toBeNull();

    await press("KeyM", "M", { ctrl: true, shift: true });
    expect(modal("music").open).toBe(false);
  });

  it("music transport shortcuts and footer buttons dispatch window events", async () => {
    await mount();
    const seen: string[] = [];
    for (const name of [
      "kai-music-toggle-play",
      "kai-music-next",
      "kai-music-previous",
      "kai-music-mute",
    ]) {
      window.addEventListener(name, () => seen.push(name));
    }
    await press("Space", " ", { ctrl: true, shift: true });
    await press("Period", ">", { ctrl: true, shift: true });
    await press("Comma", "<", { ctrl: true, shift: true });
    await press("Digit0", ")", { ctrl: true, shift: true });
    expect(seen).toEqual([
      "kai-music-toggle-play",
      "kai-music-next",
      "kai-music-previous",
      "kai-music-mute",
    ]);
  });

  it("palette 'Keyboard Shortcuts' opens Settings on the Shortcuts tab, and a normal open does not force a tab", async () => {
    await mount();
    await runAction("keyboard-shortcuts");
    expect(modal("settings").isOpen).toBe(true);
    expect(modal("settings").initialTab).toBe("shortcuts");

    await act(async () => modal("settings").onClose());
    expect(modal("settings").isOpen).toBe(false);
    expect(modal("settings").initialTab).toBeUndefined();

    await press("Comma", ",", { ctrl: true });
    expect(modal("settings").isOpen).toBe(true);
    expect(modal("settings").initialTab).toBeUndefined();
  });

  it("buttons that have a shortcut show the current key in their tooltip", async () => {
    await mount();
    const title = (selector: string) => container.querySelector<HTMLElement>(selector)!.title;
    expect(title('[aria-label="New terminal tab"]')).toBe("New tab (Ctrl+Shift+T)");
    expect(title('[aria-label="Open settings"]')).toBe("Settings (Ctrl+,)");
    // The close button of a tab (shown once there is more than one).
    await press("KeyT", "T", { ctrl: true, shift: true });
    expect(container.querySelector<HTMLElement>('button[title^="Close tab"]')!.title).toBe(
      "Close tab (Ctrl+Shift+W)"
    );
  });

  it("footer music buttons show the shortcut that does the same thing", async () => {
    await mount();
    await press("KeyM", "M", { ctrl: true, shift: true });
    const title = (label: string) =>
      container.querySelector<HTMLButtonElement>(`.music-mini [aria-label="${label}"]`)!.title;
    expect(title("Previous song")).toBe("Previous song (Ctrl+Shift+,)");
    expect(title("Next song")).toBe("Next song (Ctrl+Shift+.)");
    const mute = container.querySelector<HTMLButtonElement>(
      '.music-mini [aria-label="Mute music"], .music-mini [aria-label="Unmute music"]'
    )!;
    expect(mute.title).toBe("Mute / unmute (Ctrl+Shift+0)");
    expect(title("Play music")).toBe("Play / pause (Ctrl+Shift+Space)");
  });

  it("palette music commands turn the player on and open it when it is switched off", async () => {
    await mount();
    // Shortcut keys stay a no-op while the player is off (see the test below)...
    expect(registry.modals.music).toBeUndefined();
    // ...but picking a music command in the palette is deliberate, so it opens the player.
    await runAction("music-play-pause");
    expect(modal("music").open).toBe(true);
    expect(JSON.parse(localStorage.getItem("kai_user_settings") ?? "{}").showMusicPlayer).toBe(
      true
    );
  });

  it("palette music commands send the transport event once the player is on", async () => {
    await mount();
    await press("KeyM", "M", { ctrl: true, shift: true });
    await act(async () => {
      modal("music").onTrackChange({ title: "Lo-fi", videoId: "abc123" }, true);
    });
    const seen: string[] = [];
    for (const name of [
      "kai-music-toggle-play",
      "kai-music-next",
      "kai-music-previous",
      "kai-music-mute",
    ]) {
      window.addEventListener(name, () => seen.push(name));
    }
    await runAction("music-play-pause");
    await runAction("music-previous");
    await runAction("music-next");
    await runAction("music-mute");
    expect(seen).toEqual([
      "kai-music-toggle-play",
      "kai-music-previous",
      "kai-music-next",
      "kai-music-mute",
    ]);
  });

  it("footer play opens the player when nothing is loaded, and only toggles once a track exists", async () => {
    await mount();
    await press("KeyM", "M", { ctrl: true, shift: true });
    await act(async () => modal("music").onClose());
    expect(modal("music").open).toBe(false);
    const seen: string[] = [];
    window.addEventListener("kai-music-toggle-play", () => seen.push("toggle"));
    const footerPlay = () =>
      container.querySelector<HTMLButtonElement>(
        '[aria-label="Play music"], [aria-label="Pause music"]'
      )!;

    // Nothing loaded: the click must open the drawer, not silently do nothing.
    await act(async () => footerPlay().click());
    expect(modal("music").open).toBe(true);

    // A track exists: the drawer stays as the user left it and playback toggles.
    await act(async () => {
      modal("music").onTrackChange({ title: "Lo-fi", videoId: "abc123" }, true);
      modal("music").onClose();
    });
    seen.length = 0;
    await act(async () => footerPlay().click());
    expect(modal("music").open).toBe(false);
    expect(seen).toEqual(["toggle"]);
  });

  it("music shortcuts and footer Next/Previous open the player when nothing is loaded, not when it is disabled", async () => {
    await mount();
    // Player disabled: the shortcut stays a no-op (nothing mounted, nothing opened).
    await press("Space", " ", { ctrl: true, shift: true });
    expect(registry.modals.music).toBeUndefined();

    // Enabled, then closed, with no song loaded.
    await press("KeyM", "M", { ctrl: true, shift: true });
    await act(async () => modal("music").onClose());
    expect(modal("music").open).toBe(false);

    await press("Space", " ", { ctrl: true, shift: true });
    expect(modal("music").open).toBe(true);

    await act(async () => modal("music").onClose());
    await press("Period", ">", { ctrl: true, shift: true });
    expect(modal("music").open).toBe(true);

    await act(async () => modal("music").onClose());
    const nextBtn = container.querySelector<HTMLButtonElement>('[aria-label="Next song"]')!;
    await act(async () => nextBtn.click());
    expect(modal("music").open).toBe(true);

    // With a song loaded the same controls only dispatch, leaving the drawer as it is.
    await act(async () => {
      modal("music").onTrackChange({ title: "Lo-fi", videoId: "abc123" }, true);
      modal("music").onClose();
    });
    await press("Period", ">", { ctrl: true, shift: true });
    expect(modal("music").open).toBe(false);
  });

  it("reports the app version and runs the version-gated cache sweep on startup", async () => {
    await mount();
    expect(runCacheJanitor).toHaveBeenCalledWith("1.0.0");
    expect(modal("settings").appVersion).toBe("1.0.0");
  });

  it("a manual update check shows the banner; Later hides it for now, Dismiss remembers the version", async () => {
    await mount();
    await runAction("check-updates");
    expect(checkForUpdates).toHaveBeenCalledWith("1.0.0");
    const bannerEl = container.querySelector(".update-banner")!;
    expect(bannerEl.textContent).toContain("2.0.0");
    expect(modal("settings").updateInfo.latestVersion).toBe("2.0.0");

    const later = [...bannerEl.querySelectorAll("button")].find((b) => b.textContent === "Later")!;
    await act(async () => later.click());
    expect(container.querySelector(".update-banner")).toBeNull();

    await runAction("check-updates");
    expect(container.querySelector(".update-banner")).not.toBeNull();
    const dismiss = [...container.querySelectorAll(".update-banner button")].find(
      (b) => b.textContent === "Dismiss" || b.getAttribute("aria-label")?.startsWith("Dismiss")
    ) as HTMLElement | undefined;
    expect(dismiss).toBeDefined();
    await act(async () => dismiss!.click());
    expect(container.querySelector(".update-banner")).toBeNull();
  });

  it("opening the editor outside the desktop app surfaces the error in diagnostics and as a toast", async () => {
    await mount();
    await runAction("open-editor");
    expect(modal("diagnostics").lastError).toBe(
      "Editor launch is only available inside the desktop app."
    );
    const toast = container.querySelector('.toast-error[role="alert"]');
    expect(toast?.textContent).toContain("Editor launch is only available inside the desktop app.");
  });

  it("a toast's Details button opens diagnostics and its close button dismisses it", async () => {
    await mount();
    await runAction("open-editor");
    const details = [...container.querySelectorAll<HTMLButtonElement>(".toast button")].find(
      (b) => b.textContent === "Details"
    )!;
    await act(async () => details.click());
    expect(modal("diagnostics").isOpen).toBe(true);
    await act(async () =>
      container
        .querySelector<HTMLButtonElement>('.toast [aria-label="Dismiss notification"]')!
        .click()
    );
    expect(container.querySelector(".toast")).toBeNull();
  });

  it("a manual update check that finds nothing says so instead of staying silent", async () => {
    vi.mocked(checkForUpdates).mockResolvedValueOnce({
      updateAvailable: false,
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      releaseUrl: null,
      releaseName: null,
      releaseAuthor: null,
      selectedAsset: null,
      selectedAssetLabel: null,
      error: null,
    } as never);
    await mount();
    await runAction("check-updates");
    const toast = container.querySelector('.toast-info[role="status"]');
    expect(toast?.textContent).toContain("up to date");
    expect(container.querySelector(".update-banner")).toBeNull();
  });

  it("a failed manual update check reports the failure", async () => {
    vi.mocked(checkForUpdates).mockResolvedValueOnce({
      updateAvailable: false,
      currentVersion: "1.0.0",
      latestVersion: null,
      releaseUrl: null,
      releaseName: null,
      releaseAuthor: null,
      selectedAsset: null,
      selectedAssetLabel: null,
      error: "Update check failed (HTTP 503)",
    } as never);
    await mount();
    await runAction("check-updates");
    expect(container.querySelector(".toast-error")?.textContent).toContain("HTTP 503");
  });
});

describe("App shell: render isolation", () => {
  const totalRenders = () => [...registry.renders.values()].reduce((a, b) => a + b, 0);

  it("footer-only updates (music progress, playback state) never re-render terminals", async () => {
    await mount();
    await newTabKey();
    await press("KeyM", "M", { ctrl: true, shift: true });
    await flush();
    const before = totalRenders();
    for (let progress = 1; progress <= 20; progress++) {
      await act(async () => modal("music").onProgressChange(progress));
    }
    await act(async () => modal("music").onTrackChange({ title: "Song", videoId: "abc" }, true));
    await act(async () => modal("music").onMutedChange(true));
    expect(totalRenders()).toBe(before);
  });

  it("switching tabs re-renders only the two tabs whose visibility changed", async () => {
    await mount();
    await newTabKey();
    await newTabKey();
    const [a, b, c] = [paneId(0), paneId(1), paneId(2)];
    const before = new Map(registry.renders);
    await press("Digit1", "1");
    const rendered = (id: string) => registry.renders.get(id)! - before.get(id)!;
    expect(rendered(a)).toBeGreaterThan(0);
    expect(rendered(c)).toBeGreaterThan(0);
    expect(rendered(b)).toBe(0);
  });

  it("clicking an already-active pane does not re-render anything", async () => {
    await mount();
    await splitVerticalKey();
    const active = activeTabContent().querySelector<HTMLElement>(".active-pane")!;
    const before = totalRenders();
    for (let i = 0; i < 3; i++) {
      await act(async () => {
        active.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
        active.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      });
    }
    expect(totalRenders()).toBe(before);
  });
});

describe("App shell: window refit", () => {
  it("refits every pane of the active tab on focus, again after 150 ms and 500 ms", async () => {
    vi.useFakeTimers();
    await mount();
    await splitVerticalKey();
    const ids = terminalsIn(0);
    registry.refCalls.length = 0;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    const count = () => registry.refCalls.filter((c) => c.endsWith(":refit")).length;
    expect(count()).toBe(ids.length);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(count()).toBe(ids.length * 2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(350);
    });
    expect(count()).toBe(ids.length * 3);
  });
});

describe("App shell: header and footer", () => {
  it("has no app icon at the far left: the tab list starts the header", async () => {
    await mount();
    expect(container.querySelector(".tab-brand")).toBeNull();
    const first = container.querySelector(".tab-bar")!.firstElementChild!;
    expect(first.getAttribute("role")).toBe("tablist");
  });

  it("puts AI providers right after the search box, with no editor or Share button", async () => {
    await mount();
    const labels = [...container.querySelectorAll(".header-actions [aria-label]")].map((el) =>
      el.getAttribute("aria-label")
    );
    expect(labels.slice(0, 2)).toEqual(["Open command palette", "Open AI CLI providers"]);
    expect(labels).not.toContain("Open project in editor");
    expect(labels).not.toContain("Choose editor");
    expect(labels).not.toContain("Share my agents");
  });
});

describe("App shell: footer shell picker", () => {
  const chip = () => container.querySelector<HTMLElement>(".shell-chip")!;
  const dialog = () => container.querySelector<HTMLElement>('[role="alertdialog"]');
  const menuItems = () => [
    ...container.querySelectorAll<HTMLElement>(
      '[role="menu"][aria-label="Shell for this terminal"] [role^="menuitem"]'
    ),
  ];
  const pick = async (name: string) => {
    await act(async () => chip().click());
    const item = menuItems().find((i) => i.textContent?.includes(name))!;
    await act(async () => item.click());
    await flush();
  };
  const focusPane = async (id: string) => {
    await act(async () => registry.panes.get(id)!.onFocus());
    await flush();
  };
  /** Give a pane a live shell; `running` marks a command running in it. */
  const liveShell = (pane: string, running: boolean) => {
    registry.liveSessions.set(pane, `backend-${pane}`);
    return vi
      .spyOn(PtyService, "workReport")
      .mockResolvedValue(work(running ? [`backend-${pane}`] : []));
  };

  it("is the first footer item, ahead of the mode pill, and names the current shell", async () => {
    await mount();
    const left = container.querySelector(".status-left")!;
    expect(left.firstElementChild!.classList.contains("shell-picker")).toBe(true);
    expect(chip().textContent).toContain("Bash (Mock)");
    await act(async () => chip().click());
    expect(menuItems().map((i) => i.getAttribute("aria-checked"))).toEqual(["true", "false"]);
  });

  it("switches an idle terminal in place, with no question, and keeps its folder", async () => {
    await mount();
    const id = paneId(0);
    await resolveCwd(id, "/work/proj");
    const busy = liveShell(id, false);
    await pick("Zsh");
    expect(dialog()).toBeNull();
    expect(busy).toHaveBeenCalledWith([`backend-${id}`]);
    const props = registry.panes.get(id)!;
    expect(props.selectedShell.id).toBe("zsh");
    expect(props.resetKey).toBe(1);
    expect(props.cwd).toBe("/work/proj");
    expect(terminalsIn(0)).toEqual([id]);
    expect(chip().textContent).toContain("Zsh (Mock)");
  });

  it("never stops a running command: the shell opens beside it, in the same folder", async () => {
    await mount();
    const id = paneId(0);
    await resolveCwd(id, "/work/proj");
    liveShell(id, true);
    await pick("Zsh");
    expect(dialog()).toBeNull();
    // The busy terminal is untouched: same shell, never re-spawned.
    expect(registry.panes.get(id)!.selectedShell.id).toBe("bash");
    expect(registry.panes.get(id)!.resetKey ?? 0).toBe(0);
    // The chosen shell runs in a new pane beside it, which takes the focus.
    const ids = terminalsIn(0);
    expect(ids).toHaveLength(2);
    const beside = registry.panes.get(ids[1])!;
    expect(beside.selectedShell.id).toBe("zsh");
    expect(beside.cwd).toBe("/work/proj");
    expect(chip().textContent).toContain("Zsh (Mock)");
    expect(container.querySelector(".toast-info")?.textContent).toContain("Nothing was stopped");
  });

  /** The terminal was left untouched and the chosen shell opened beside it. */
  const openedBeside = (id: string) => {
    expect(registry.panes.get(id)!.selectedShell.id).toBe("bash");
    expect(registry.panes.get(id)!.resetKey ?? 0).toBe(0);
    const ids = terminalsIn(0);
    expect(ids).toHaveLength(2);
    expect(registry.panes.get(ids[1])!.selectedShell.id).toBe("zsh");
  };

  it("REL2-01: a terminal Kai cannot check is never restarted; the shell opens beside it", async () => {
    await mount();
    const id = paneId(0);
    registry.liveSessions.set(id, `backend-${id}`);
    vi.spyOn(PtyService, "workReport").mockResolvedValue(work([], [`backend-${id}`]));
    await pick("Zsh");
    expect(dialog()).toBeNull();
    openedBeside(id);
    expect(container.querySelector(".toast-info")?.textContent).toContain(
      "Kai could not confirm this terminal is idle"
    );
  });

  it("REL2-01: a failed check is treated as unknown, never as idle", async () => {
    await mount();
    const id = paneId(0);
    registry.liveSessions.set(id, `backend-${id}`);
    vi.spyOn(PtyService, "workReport").mockRejectedValue(new Error("backend unavailable"));
    await pick("Zsh");
    openedBeside(id);
  });

  it("REL2-01: a terminal that restarted while it was being checked is left alone", async () => {
    await mount();
    const id = paneId(0);
    registry.liveSessions.set(id, `backend-${id}`);
    vi.spyOn(PtyService, "workReport").mockImplementation(async () => {
      registry.liveSessions.set(id, `backend-${id}-respawned`);
      return work([]);
    });
    await pick("Zsh");
    openedBeside(id);
  });

  it("REL2-01: rapid repeated picks act once, on the first choice", async () => {
    await mount();
    const id = paneId(0);
    registry.liveSessions.set(id, `backend-${id}`);
    let answer: (r: ReturnType<typeof work>) => void = () => {};
    const check = vi
      .spyOn(PtyService, "workReport")
      .mockImplementation(() => new Promise((resolve) => (answer = resolve)));
    await pick("Zsh");
    await pick("Bash"); // while the first is still being checked
    await pick("Zsh");
    expect(check).toHaveBeenCalledTimes(1);
    await act(async () => answer(work([`backend-${id}`])));
    await flush();
    openedBeside(id);
  });

  it("REL2-01: with several terminals, only the focused one is checked and switched", async () => {
    await mount();
    await splitVerticalKey();
    const [first, second] = terminalsIn(0);
    registry.liveSessions.set(first, `backend-${first}`);
    registry.liveSessions.set(second, `backend-${second}`);
    // The first terminal runs a command; the focused (second) one is idle.
    const check = vi
      .spyOn(PtyService, "workReport")
      .mockImplementation(async (ids?: string[]) =>
        work((ids ?? []).filter((s) => s === `backend-${first}`))
      );
    await focusPane(second);
    await pick("Zsh");
    expect(check).toHaveBeenCalledWith([`backend-${second}`]);
    expect(registry.panes.get(second)!.selectedShell.id).toBe("zsh");
    expect(registry.panes.get(second)!.resetKey).toBe(1);
    expect(registry.panes.get(first)!.resetKey ?? 0).toBe(0);
    expect(terminalsIn(0)).toHaveLength(2);
  });

  it("choosing the shell already running does nothing", async () => {
    await mount();
    const id = paneId(0);
    await pick("Bash");
    expect(dialog()).toBeNull();
    expect(registry.panes.get(id)!.resetKey ?? 0).toBe(0);
  });

  it("each terminal keeps its own shell and the footer follows the focused one", async () => {
    await mount();
    await splitVerticalKey();
    const [first, second] = terminalsIn(0);
    await focusPane(second);
    await pick("Zsh");
    expect(registry.panes.get(second)!.selectedShell.id).toBe("zsh");
    expect(registry.panes.get(first)!.selectedShell.id).toBe("bash");
    expect(registry.panes.get(first)!.resetKey ?? 0).toBe(0);
    expect(chip().textContent).toContain("Zsh");
    await focusPane(first);
    expect(chip().textContent).toContain("Bash");
  });

  it("a split opens in the shell of the terminal it was split from", async () => {
    await mount();
    await pick("Zsh");
    await splitVerticalKey();
    const ids = terminalsIn(0);
    expect(ids).toHaveLength(2);
    expect(registry.panes.get(ids[1])!.selectedShell.id).toBe("zsh");
  });

  it("the chosen shell is saved with the session", async () => {
    await mount();
    await pick("Zsh");
    await layoutSaved();
    const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "[]") as Array<{
      shellPath?: string;
      panes?: Array<{ shellPath?: string }>;
    }>;
    const paths = saved.flatMap((t) => [t.shellPath, ...(t.panes ?? []).map((p) => p.shellPath)]);
    expect(paths).toContain("/bin/zsh");
  });
});

describe("App shell: closing live work asks first", () => {
  const dialog = () => container.querySelector<HTMLElement>('[role="alertdialog"]');
  const dialogButton = (label: string) =>
    [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(
      (b) => b.textContent === label
    );
  const click = async (el: Element | undefined) => {
    await act(async () => (el as HTMLElement).click());
    await flush();
  };
  const closeTabButton = (title: string) =>
    container.querySelector<HTMLElement>(`[aria-label="Close ${title}"]`)!;
  /** Mark a pane as having a live shell, optionally with a command running in it. */
  const liveShell = (pane: string, running: boolean) => {
    registry.liveSessions.set(pane, `backend-${pane}`);
    return running ? [`backend-${pane}`] : [];
  };

  it("closes an idle tab immediately, with no dialog", async () => {
    await mount();
    await newTabKey();
    const busy = vi.spyOn(PtyService, "workReport").mockResolvedValue(work([]));
    liveShell(paneId(1), false);
    await click(closeTabButton("Terminal 2"));
    expect(busy).toHaveBeenCalledTimes(1); // asked once; nothing was running
    expect(dialog()).toBeNull();
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });

  it("does not even query the backend for a tab whose shell never started", async () => {
    await mount();
    await newTabKey();
    const busy = vi.spyOn(PtyService, "workReport");
    await click(closeTabButton("Terminal 2"));
    expect(busy).not.toHaveBeenCalled();
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });

  it("asks before closing a tab with a running command; Cancel keeps it", async () => {
    await mount();
    await newTabKey();
    const running = liveShell(paneId(1), true);
    vi.spyOn(PtyService, "workReport").mockResolvedValue(work(running));

    await click(closeTabButton("Terminal 2"));
    expect(dialog()).not.toBeNull();
    expect(dialog()!.textContent).toContain("still running");
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]); // nothing closed yet

    await click(dialogButton("Cancel"));
    expect(dialog()).toBeNull();
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
  });

  it("closes the tab once the question is confirmed", async () => {
    await mount();
    await newTabKey();
    const running = liveShell(paneId(1), true);
    vi.spyOn(PtyService, "workReport").mockResolvedValue(work(running));

    await click(closeTabButton("Terminal 2"));
    await click(dialogButton("Close tab"));
    expect(dialog()).toBeNull();
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });

  it("covers the shortcut path too (Ctrl+Shift+W) and ignores repeats while asking", async () => {
    await mount();
    await newTabKey();
    const running = liveShell(paneId(1), true);
    const busy = vi.spyOn(PtyService, "workReport").mockResolvedValue(work(running));

    await press("KeyW", "w", { ctrl: true, shift: true });
    await flush();
    expect(dialog()).not.toBeNull();
    await press("KeyW", "w", { ctrl: true, shift: true }); // second press while asking
    await flush();
    expect(busy).toHaveBeenCalledTimes(1);
    expect(tabTitles()).toEqual(["Terminal 1", "Terminal 2"]);
  });

  it("asks before closing a pane that runs a command, and keeps the pane on Cancel", async () => {
    await mount();
    await splitVerticalKey();
    const [first, second] = terminalsIn(0);
    expect(first).toBeDefined();
    // The second pane is the active one after a split.
    const running = liveShell(second, true);
    liveShell(first, false);
    vi.spyOn(PtyService, "workReport").mockResolvedValue(work(running));

    await press("KeyW", "w", { alt: true, shift: true });
    await flush();
    expect(dialog()?.textContent).toContain("Close this pane?");
    expect(terminalsIn(0)).toHaveLength(2);

    await click(dialogButton("Cancel"));
    expect(terminalsIn(0)).toHaveLength(2);

    await press("KeyW", "w", { alt: true, shift: true });
    await flush();
    registry.refCalls.length = 0;
    await click(dialogButton("Close pane"));
    expect(terminalsIn(0)).toHaveLength(1);
    // After the confirmation, the pane that is left takes the keyboard (FUNC-10).
    await act(async () => {
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(registry.refCalls).toContain(`${first}:focus`);
  });

  it("asks before a workspace load replaces tabs that run a command", async () => {
    await mount();
    const running = liveShell(paneId(0), true);
    vi.spyOn(PtyService, "workReport").mockResolvedValue(work(running));
    const workspace = {
      id: "w1",
      name: "W",
      createdAt: 1,
      updatedAt: 1,
      tabs: [{ title: "One", cwd: "/w/one" }],
    };

    await act(async () => modal("workspace").onLoadWorkspace(workspace));
    await flush();
    expect(dialog()?.textContent).toContain("Replace the open tabs?");
    expect(tabTitles()).toEqual(["Terminal 1"]); // not replaced yet

    await click(dialogButton("Cancel"));
    expect(tabTitles()).toEqual(["Terminal 1"]);

    await act(async () => modal("workspace").onLoadWorkspace(workspace));
    await flush();
    await click(dialogButton("Load workspace"));
    expect(tabTitles()).toEqual(["One"]);
  });

  it("a shell that exits by itself closes its pane without any question", async () => {
    await mount();
    await newTabKey();
    const second = paneId(1);
    const running = liveShell(second, true);
    const busy = vi.spyOn(PtyService, "workReport").mockResolvedValue(work(running));
    await exitPane(second, 0);
    expect(dialog()).toBeNull();
    expect(busy).not.toHaveBeenCalled();
    expect(tabTitles()).toEqual(["Terminal 1"]);
  });
});
