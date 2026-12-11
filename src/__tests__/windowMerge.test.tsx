// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * useWindowMerge's listeners (`kai-tab-incoming`, `kai-merge-into`) go through the shared
 * listener group: removed on unmount, also when they finish registering after it, and a window
 * that is gone never takes the tabs handed to it.
 */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bus = vi.hoisted(() => ({
  handlers: new Map<string, (e: { payload: unknown }) => void>(),
  removed: [] as string[],
  gate: null as Promise<void> | null,
  fail: new Set<string>(),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, cb: (e: { payload: unknown }) => void) => {
    if (bus.gate) await bus.gate;
    if (bus.fail.has(name)) throw new Error(`cannot listen to ${name}`);
    bus.handlers.set(name, cb);
    return () => {
      bus.handlers.delete(name);
      bus.removed.push(name);
    };
  },
}));
vi.mock("../services/ptyService", () => ({ isTauriAvailable: () => true }));
const windows = vi.hoisted(() => ({
  take: vi.fn(async (): Promise<unknown[]> => []),
  merge: vi.fn(async () => 1),
}));
vi.mock("../services/terminalWindows", () => ({
  takeIncomingTabs: windows.take,
  mergeTerminalWindows: windows.merge,
}));
vi.mock("../services/windowLayouts", () => ({
  currentWindowLabel: async () => "main",
  liveTerminalWindowLabels: async () => ["main", "term-2"],
}));

import { useWindowMerge } from "../hooks/useWindowMerge";
import type { TabSeed } from "../services/terminalWindows";

let root: Root;
let host: HTMLElement;
let receiveTabs: ReturnType<typeof vi.fn>;
let moveAllTo: ReturnType<typeof vi.fn>;

function Host() {
  useWindowMerge({
    receiveTabs: receiveTabs as unknown as (seeds: TabSeed[]) => void,
    moveAllTo: moveAllTo as unknown as (target: string) => Promise<void>,
    notify: () => {},
  });
  return null;
}

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const mount = () => act(async () => root.render(createElement(Host)));
const unmount = () => act(async () => root.unmount());

beforeEach(() => {
  bus.handlers.clear();
  bus.removed = [];
  bus.gate = null;
  bus.fail.clear();
  windows.take.mockReset();
  windows.take.mockResolvedValue([]);
  receiveTabs = vi.fn();
  moveAllTo = vi.fn(async () => {});
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  host.remove();
  vi.restoreAllMocks();
});

describe("useWindowMerge listeners", () => {
  it("receives handed-over tabs and merge requests, and removes both listeners on unmount", async () => {
    await mount();
    await flush();
    expect([...bus.handlers.keys()].sort()).toEqual(["kai-merge-into", "kai-tab-incoming"]);

    windows.take.mockResolvedValueOnce([{ title: "api" }]);
    await act(async () => bus.handlers.get("kai-tab-incoming")!({ payload: null }));
    await flush();
    expect(receiveTabs).toHaveBeenCalledWith([{ title: "api" }]);

    await act(async () => bus.handlers.get("kai-merge-into")!({ payload: "term-2" }));
    expect(moveAllTo).toHaveBeenCalledWith("term-2");

    await unmount();
    expect(bus.removed.sort()).toEqual(["kai-merge-into", "kai-tab-incoming"]);
    expect(bus.handlers.size).toBe(0);
  });

  it("removes listeners that finish registering after the unmount, and leaves the tabs alone", async () => {
    let open!: () => void;
    bus.gate = new Promise<void>((r) => (open = r));
    await mount();
    await unmount();
    open();
    await flush();
    // Removed as soon as they arrived: nothing is left listening for a dead window.
    expect(bus.removed.sort()).toEqual(["kai-merge-into", "kai-tab-incoming"]);
    expect(bus.handlers.size).toBe(0);
    // The tabs another window handed over stay for the window that is still there.
    expect(windows.take).not.toHaveBeenCalled();
    expect(receiveTabs).not.toHaveBeenCalled();
  });

  it("a listener that cannot register does not leak the one that did", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    bus.fail.add("kai-merge-into");
    await mount();
    await flush();
    expect(warn).toHaveBeenCalled();
    expect([...bus.handlers.keys()]).toEqual(["kai-tab-incoming"]);
    await unmount();
    expect(bus.removed).toEqual(["kai-tab-incoming"]);
    expect(bus.handlers.size).toBe(0);
  });
});
