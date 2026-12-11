import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * FUNC-07: closing a window while other terminal windows stay open makes it forget its layout
 * (it was closed on purpose); closing the last one, which ends the app, keeps it for next launch.
 */
let live: string[] | null = [];
const invoke = vi.fn(async (..._args: unknown[]) => undefined);
const systemClose = vi.fn(async () => {});
vi.mock("../services/ptyService", () => ({ isTauriAvailable: () => true }));
vi.mock("../services/windowLayouts", () => ({ liveTerminalWindowLabels: async () => live }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ close: systemClose }) }));

beforeEach(() => {
  invoke.mockReset();
  invoke.mockImplementation(async () => undefined);
  systemClose.mockClear();
});

const refusal = `work-at-risk:${JSON.stringify({ sessions: 1, running: ["s9"], unknown: [] })}`;

describe("closeAppWindow and individual-close handlers", () => {
  it("runs the handlers when other terminal windows stay open, before closing", async () => {
    const { closeAppWindow, onIndividualWindowClose } = await import("../services/appWindow");
    const order: string[] = [];
    invoke.mockImplementationOnce(async () => void order.push("close"));
    const off = onIndividualWindowClose(() => void order.push("forget"));
    live = ["main", "term-2"];
    expect(await closeAppWindow()).toBe(true);
    expect(order).toEqual(["forget", "close"]);
    off();
  });

  it("does not run them when this is the last window (closing it ends the app)", async () => {
    const { closeAppWindow, onIndividualWindowClose } = await import("../services/appWindow");
    const handler = vi.fn();
    const off = onIndividualWindowClose(handler);
    live = ["main"];
    await closeAppWindow();
    expect(handler).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("close_app_window", { acknowledged: [] });
    off();
  });

  it("keeps the layout when the open windows cannot be read", async () => {
    const { closeAppWindow, onIndividualWindowClose } = await import("../services/appWindow");
    const handler = vi.fn();
    const off = onIndividualWindowClose(handler);
    live = null;
    await closeAppWindow();
    expect(handler).not.toHaveBeenCalled();
    off();
  });

  it("tells the backend which sessions the user agreed to end (R4)", async () => {
    const { closeAppWindow } = await import("../services/appWindow");
    live = ["main"];
    expect(await closeAppWindow(["s1", "s2"])).toBe(true);
    expect(invoke).toHaveBeenCalledWith("close_app_window", { acknowledged: ["s1", "s2"] });
  });

  it("a protected close hands a backend refusal back, so the user is asked again", async () => {
    const { closeAppWindow } = await import("../services/appWindow");
    live = ["main"];
    invoke.mockImplementationOnce(async () => {
      throw refusal;
    });
    await expect(closeAppWindow(["s1"])).rejects.toBe(refusal);
    // Nothing else closes the window behind the question's back.
    expect(systemClose).not.toHaveBeenCalled();
  });

  it("a close nothing asked about turns a refusal into an ordinary close request", async () => {
    const { closeAppWindow } = await import("../services/appWindow");
    live = ["main"];
    invoke.mockImplementationOnce(async () => {
      throw refusal;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // The system close is held back by the backend and handed to the page, which asks.
    expect(await closeAppWindow()).toBe(true);
    expect(systemClose).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("a refused close undoes the handlers: the window stays and keeps its layout", async () => {
    const { closeAppWindow, onIndividualWindowClose } = await import("../services/appWindow");
    const order: string[] = [];
    const off = onIndividualWindowClose(() => {
      order.push("forget");
      return () => order.push("remember");
    });
    live = ["main", "term-2"];
    invoke.mockImplementationOnce(async () => {
      throw refusal;
    });
    await expect(closeAppWindow(["s1"])).rejects.toBe(refusal);
    expect(order).toEqual(["forget", "remember"]);
    off();
  });

  it("a failing handler does not stop the close or the other handlers", async () => {
    const { closeAppWindow, onIndividualWindowClose } = await import("../services/appWindow");
    const second = vi.fn();
    const offA = onIndividualWindowClose(() => {
      throw new Error("boom");
    });
    const offB = onIndividualWindowClose(second);
    live = ["main", "term-2"];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await closeAppWindow()).toBe(true);
    expect(second).toHaveBeenCalled();
    warn.mockRestore();
    offA();
    offB();
  });
});
