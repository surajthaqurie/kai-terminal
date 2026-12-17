// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PaneAdoption } from "../types/terminal";
import type { HandoffRelease } from "../services/terminalWindows";

// ---- a small stand-in for xterm: enough surface for TerminalView, records writes ----
const terminals: FakeTerm[] = [];
class FakeTerm {
  cols = 80;
  rows = 24;
  options: Record<string, unknown> = { scrollback: 1000 };
  element: HTMLElement | undefined = undefined;
  textarea: HTMLTextAreaElement | undefined = undefined;
  unicode = { activeVersion: "6" };
  modes = { bracketedPasteMode: false };
  buffer = { active: { type: "normal" } };
  parser = { registerOscHandler: () => ({ dispose() {} }) };
  written: string[] = [];
  resizes: Array<[number, number]> = [];
  constructor(opts?: Record<string, unknown>) {
    Object.assign(this.options, opts);
    terminals.push(this);
  }
  loadAddon() {}
  open() {}
  write(data: string, cb?: () => void) {
    this.written.push(data);
    if (cb) queueMicrotask(cb);
  }
  writeln(data: string) {
    this.written.push(`${data}\n`);
  }
  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.resizes.push([cols, rows]);
  }
  onData() {
    return { dispose() {} };
  }
  attachCustomKeyEventHandler() {}
  refresh() {}
  scrollToBottom() {}
  scrollToTop() {}
  clearTextureAtlas() {}
  clear() {}
  selectAll() {}
  hasSelection() {
    return false;
  }
  getSelection() {
    return "";
  }
  focus() {}
  dispose() {}
}

vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerm }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-image", () => ({ ImageAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    onDidChangeResults() {
      return { dispose() {} };
    }
  },
}));
vi.mock("@xterm/addon-serialize", () => ({
  SerializeAddon: class {
    serialize(opts?: { scrollback?: number }) {
      return `SNAPSHOT(scrollback=${opts?.scrollback})`;
    }
  },
}));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    onContextLoss() {
      return { dispose() {} };
    }
    dispose() {}
  },
}));

// ---- the backend, as TerminalView sees it ----
type Listener<T> = (payload: T) => void;
const outputListeners = new Set<Listener<{ id: string; data: string }>>();
const exitListeners = new Set<Listener<{ id: string; exit_code?: number | null }>>();
const createPty = vi.fn();
const closePty = vi.fn(async (_id: string) => {});
const finish = vi.fn<(id: string) => Promise<HandoffRelease>>();

vi.mock("../services/ptyService", () => ({
  isTauriAvailable: () => true,
  ptyService: {
    onPtyOutput: async (cb: Listener<{ id: string; data: string }>) => {
      outputListeners.add(cb);
      return () => outputListeners.delete(cb);
    },
    onPtyExit: async (cb: Listener<{ id: string; exit_code?: number | null }>) => {
      exitListeners.add(cb);
      return () => exitListeners.delete(cb);
    },
    onPtyCwd: async () => () => {},
    resizePty: vi.fn(async () => {}),
    closePty: (id: string) => closePty(id),
  },
  PtyService: {
    createPty: (...args: unknown[]) => createPty(...args),
    closePty: (id: string) => closePty(id),
    writeToPty: vi.fn(async () => {}),
    getPtyCwd: vi.fn(async () => null),
    ackOutput: vi.fn(async () => {}),
  },
}));
vi.mock("../services/terminalWindows", () => ({
  handoffFinish: (id: string) => finish(id),
  isSecondaryTerminalWindow: () => false,
}));

// async: React 19 returns a thenable for act() either way, and awaiting it flushes pending
// work; an async callback makes the types say so (@types/react types the sync form as void).
const emitOutput = (id: string, data: string) =>
  act(async () => outputListeners.forEach((l) => l({ id, data })));

const adoption: PaneAdoption = { ptyId: "pty-moved", snapshot: "SCREEN", cols: 120, rows: 40 };
const none: HandoffRelease = { data: [], exited: false, exit_code: null };

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  terminals.length = 0;
  outputListeners.clear();
  exitListeners.clear();
  createPty.mockReset();
  closePty.mockClear();
  finish.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function mount(props: Record<string, unknown> = {}) {
  const { TerminalView } = await import("../components/TerminalView");
  const ref = createRef<import("../components/TerminalView").TerminalViewRef>();
  const onSessionStatusChange = vi.fn();
  const onExit = vi.fn();
  await act(async () => {
    root.render(
      createElement(TerminalView, {
        ref,
        sessionId: "pane-1",
        visible: true,
        adopt: adoption,
        onSessionStatusChange,
        onExit,
        ...props,
      })
    );
  });
  return { ref, onSessionStatusChange, onExit };
}

const tick = (ms = 0) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

describe("TerminalView attaching to a shell moved from another window", () => {
  it("redraws the screen, adds what was held, then goes live, without starting a shell", async () => {
    finish.mockResolvedValue({ data: ["held-1", "held-2"], exited: false, exit_code: null });
    const { onSessionStatusChange } = await mount();
    await tick(20);

    expect(createPty).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith("pty-moved");
    const term = terminals[0];
    // Drawn at the grid the snapshot was taken at, and in order: screen, then held output.
    expect(term.resizes[0]).toEqual([120, 40]);
    expect(term.written.indexOf("SCREEN")).toBeGreaterThanOrEqual(0);
    expect(term.written.indexOf("SCREEN")).toBeLessThan(term.written.indexOf("held-1"));
    expect(term.written.indexOf("held-1")).toBeLessThan(term.written.indexOf("held-2"));
    expect(onSessionStatusChange).toHaveBeenCalledWith("connected");

    // Live output for that session now reaches the terminal.
    await emitOutput("pty-moved", "live-line");
    await tick(300);
    expect(terminals[0].written.join("")).toContain("live-line");
  });

  it("keeps output that arrives while attaching behind the held output", async () => {
    let release!: (r: HandoffRelease) => void;
    finish.mockReturnValue(new Promise<HandoffRelease>((resolve) => (release = resolve)));
    await mount();
    await tick(5);

    // The shell prints while the held output is still on its way.
    await emitOutput("pty-moved", "early-live");
    await act(async () => release({ data: ["held"], exited: false, exit_code: null }));
    await tick(300);

    const all = terminals[0].written.join("|");
    expect(all.indexOf("held")).toBeGreaterThanOrEqual(0);
    expect(all.indexOf("held")).toBeLessThan(all.indexOf("early-live"));
  });

  it("ignores output of other sessions", async () => {
    finish.mockResolvedValue(none);
    await mount();
    await tick(20);
    await emitOutput("some-other-session", "not mine");
    await tick(300);
    expect(terminals[0].written.join("")).not.toContain("not mine");
  });

  it("reports an exit that happened during the move", async () => {
    finish.mockResolvedValue({ data: ["bye"], exited: true, exit_code: 3 });
    const { onExit, onSessionStatusChange } = await mount();
    await tick(20);
    expect(onSessionStatusChange).toHaveBeenCalledWith("disconnected");
    expect(onExit).toHaveBeenCalledWith(3);
  });

  it("closing the pane while it is still attaching ends the moved shell", async () => {
    finish.mockReturnValue(new Promise<HandoffRelease>(() => {}));
    await mount();
    await tick(5);
    await act(async () => root.unmount());
    expect(closePty).toHaveBeenCalledWith("pty-moved");
    root = createRoot(host); // so afterEach can unmount
  });

  it("closing the pane before the attach has even started ends the moved shell (R2)", async () => {
    finish.mockReturnValue(new Promise<HandoffRelease>(() => {}));
    await import("../components/TerminalView"); // loaded on the real clock
    // The attach is deferred by a timer. Hold the timers: on a slow machine it would otherwise
    // run while `mount` is still settling, before the pane can be closed.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await mount();
      // Unmounted before the deferred attach ran: no hand-off was asked for yet.
      await act(async () => root.unmount());
      expect(closePty).toHaveBeenCalledWith("pty-moved");
      await act(async () => void (await vi.advanceTimersByTimeAsync(1000)));
      expect(finish).not.toHaveBeenCalled(); // and it never runs for the closed pane
    } finally {
      vi.useRealTimers();
      root = createRoot(host);
    }
  });

  it("closes the shell when the pane closes after attaching", async () => {
    finish.mockResolvedValue(none);
    await mount();
    await tick(20);
    await act(async () => root.unmount());
    expect(closePty).toHaveBeenCalledWith("pty-moved");
    root = createRoot(host);
  });

  it("a pane without an adoption still starts its own shell", async () => {
    createPty.mockResolvedValue({ id: "fresh", shell_path: "sh", cwd: "/", cols: 80, rows: 24 });
    await mount({ adopt: undefined });
    await tick(120);
    expect(createPty).toHaveBeenCalledTimes(1);
    expect(finish).not.toHaveBeenCalled();
  });
});

describe("hand-off failure and exit edge cases (REL-08)", () => {
  it("Retry after a failed attach ends the moved shell instead of leaving it running unseen", async () => {
    finish.mockRejectedValue(new Error("window gone"));
    createPty.mockResolvedValue({ id: "fresh", shell_path: "sh", cwd: "/", cols: 80, rows: 24 });
    const { onSessionStatusChange } = await mount();
    await tick(20);
    expect(onSessionStatusChange).toHaveBeenCalledWith("error", "window gone");
    expect(closePty).not.toHaveBeenCalled();

    // The Retry banner re-spawns the pane (resetKey bump) with a brand-new shell.
    await mount({ adopt: undefined, resetKey: 1 });
    await tick(120);
    expect(closePty).toHaveBeenCalledWith("pty-moved");
    expect(createPty).toHaveBeenCalledTimes(1);
  });

  it("reports an exit seen twice (held event + hand-off result) once", async () => {
    let release!: (r: HandoffRelease) => void;
    finish.mockReturnValue(new Promise<HandoffRelease>((resolve) => (release = resolve)));
    const { onExit } = await mount();
    await tick(5);
    // The shell dies while attaching: the pty-exit event is held, and the hand-off result says so too.
    act(() => exitListeners.forEach((l) => l({ id: "pty-moved", exit_code: 2 })));
    await act(async () => release({ data: [], exited: true, exit_code: 2 }));
    await tick(50);
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(2);
  });
});

describe("TerminalView handing its shell to another window", () => {
  async function attached() {
    finish.mockResolvedValue(none);
    const mounted = await mount();
    await tick(20);
    return mounted;
  }

  it("reports a shell it is still attaching to, so closing, switching and moving see it (R2)", async () => {
    let release!: (r: HandoffRelease) => void;
    finish.mockReturnValue(new Promise<HandoffRelease>((resolve) => (release = resolve)));
    const { ref } = await mount();
    // Before the attach starts and while it runs, the session is this pane's.
    expect(ref.current!.handoffSessionId()).toBe("pty-moved");
    expect(ref.current!.handoffAttaching?.()).toBe(true);
    await tick(5);
    expect(ref.current!.handoffSessionId()).toBe("pty-moved");
    expect(ref.current!.handoffAttaching?.()).toBe(true);
    await act(async () => release(none));
    await tick(20);
    expect(ref.current!.handoffSessionId()).toBe("pty-moved");
    expect(ref.current!.handoffAttaching?.()).toBe(false);
  });

  it("writes a visible notice before held output whose oldest part was dropped (R6)", async () => {
    finish.mockResolvedValue({
      data: ["kept tail"],
      exited: false,
      exit_code: null,
      truncated: true,
    });
    await mount();
    await tick(20);
    const text = terminals[0].written.join("");
    expect(text).toContain("Earlier output was skipped");
    expect(text.indexOf("Earlier output was skipped")).toBeLessThan(text.indexOf("kept tail"));
  });

  it("writes the same notice when a cancelled move hands back truncated output (R6)", async () => {
    const { ref } = await attached();
    act(() =>
      ref.current!.handoffResume({
        data: ["kept"],
        exited: false,
        exit_code: null,
        truncated: true,
      })
    );
    await tick(300);
    expect(terminals[0].written.join("")).toContain("Earlier output was skipped");
  });

  it("knows its session and snapshots the screen with its grid", async () => {
    const { ref } = await attached();
    expect(ref.current!.handoffSessionId()).toBe("pty-moved");
    const cap = await ref.current!.handoffCapture();
    expect(cap).toMatchObject({
      ptyId: "pty-moved",
      cols: terminals[0].cols,
      rows: terminals[0].rows,
    });
    expect(cap!.snapshot).toContain("SNAPSHOT");
  });

  it("carries the whole scrollback when it is small", async () => {
    const { ref } = await attached();
    terminals[0].options.scrollback = 500;
    expect((await ref.current!.handoffCapture())!.snapshot).toBe("SNAPSHOT(scrollback=500)");
  });

  it("carries the whole default scrollback, not just the newest 4,000 rows (REL-08)", async () => {
    const { ref } = await attached();
    terminals[0].options.scrollback = 10_000; // the default setting
    const cap = await ref.current!.handoffCapture();
    expect(cap!.snapshot).toBe("SNAPSHOT(scrollback=10000)");
  });

  it("lets go of the session WITHOUT closing it, so the new window keeps the shell", async () => {
    const { ref } = await attached();
    act(() => ref.current!.handoffRelease());
    expect(ref.current!.handoffSessionId()).toBeNull();
    await act(async () => root.unmount());
    expect(closePty).not.toHaveBeenCalled();
    root = createRoot(host);
  });

  it("has nothing to capture once released", async () => {
    const { ref } = await attached();
    act(() => ref.current!.handoffRelease());
    expect(await ref.current!.handoffCapture()).toBeNull();
  });

  it("writes output held during a move that did not happen back into the terminal", async () => {
    const { ref } = await attached();
    act(() =>
      ref.current!.handoffResume({ data: ["kept-1", "kept-2"], exited: false, exit_code: null })
    );
    const text = terminals[0].written.join("");
    expect(text).toContain("kept-1");
    expect(text).toContain("kept-2");
  });
});

describe("TerminalView saving itself for a page reload (REL2-04)", () => {
  it("names the shell it is starting by a token, until it knows its id (P3-N1)", async () => {
    let resolve!: (info: unknown) => void;
    createPty.mockReturnValue(new Promise((r) => (resolve = r)));
    const { ref } = await mount({ adopt: undefined });
    await tick(120);
    expect(createPty).toHaveBeenCalledTimes(1);
    const token = createPty.mock.calls[0][1] as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    // A reload now saves the token, so the new page finds this shell instead of a Recovered tab.
    expect(ref.current!.reloadCapture(1000)).toBeNull();
    expect(ref.current!.reloadSpawnToken()).toBe(token);
    await act(async () => resolve({ id: "fresh", shell_path: "sh", cwd: "/", cols: 80, rows: 24 }));
    await tick(20);
    expect(ref.current!.reloadSpawnToken()).toBeNull();
    expect(ref.current!.reloadCapture(1000)?.ptyId).toBe("fresh");
  });

  it("has nothing to save before it has a session", async () => {
    finish.mockReturnValue(new Promise<HandoffRelease>(() => {}));
    createPty.mockReturnValue(new Promise(() => {}));
    const { ref } = await mount({ adopt: undefined });
    await tick(5);
    expect(ref.current!.reloadCapture(1000)).toBeNull();
  });

  it("captures synchronously: the session at once, the screen once the serializer is loaded", async () => {
    finish.mockResolvedValue(none);
    const { ref } = await mount();
    await tick(20);
    // pagehide cannot wait for the lazily loaded serializer: the session id is saved anyway.
    const early = ref.current!.reloadCapture(1_000_000);
    expect(early).toEqual({
      ptyId: "pty-moved",
      snapshot: "",
      cols: terminals[0].cols,
      rows: terminals[0].rows,
    });
    // It is loaded a few seconds after the shell starts, without anything asking for it.
    await tick(3200);
    expect(ref.current!.reloadCapture(1_000_000)!.snapshot).toMatch(/^SNAPSHOT\(scrollback=\d+\)$/);
    // The per-pane budget bounds what is saved: scrollback is dropped first, and a screen
    // that is still too big is not saved at all (never cut mid-escape-sequence).
    const fitted = ref.current!.reloadCapture(22)!.snapshot;
    expect(fitted).toMatch(/^SNAPSHOT\(scrollback=\d\)$/);
    expect(fitted.length).toBeLessThanOrEqual(22);
    expect(ref.current!.reloadCapture(5)).toMatchObject({ ptyId: "pty-moved", snapshot: "" });
  });

  it("a pane that reattached after a reload starts no shell and closes it when closed", async () => {
    finish.mockResolvedValue({ data: ["held during reload"], exited: false, exit_code: null });
    await mount({ adopt: { ptyId: "pty-reloaded", snapshot: "", cols: 100, rows: 30 } });
    await tick(20);
    expect(createPty).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledTimes(1);
    expect(finish).toHaveBeenCalledWith("pty-reloaded");
    expect(terminals[0].written).toContain("held during reload");
    await act(async () => root.unmount());
    expect(closePty).toHaveBeenCalledWith("pty-reloaded");
    root = createRoot(host);
  });
});
