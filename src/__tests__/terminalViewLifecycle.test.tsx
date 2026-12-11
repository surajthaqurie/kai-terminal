// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../services/settingsService";

/**
 * The pane lifecycle of the real TerminalView, end to end through its extracted pieces (Phase 5):
 * listener registration and cleanup, PTY ownership per pane, output routed by session id across
 * several panes, typed input through the ghost-typing guard, container resize, the reload capture,
 * a Retry respawn and unmount. xterm and the backend are fakes; the component code is real.
 */
type Handler = (payload: never) => void;
const bus = {
  output: new Set<Handler>(),
  exit: new Set<Handler>(),
  cwd: new Set<Handler>(),
};
/** When set, listener registration waits for it (a pane unmounted before `listen` resolved). */
let listenerGate: Promise<void> | null = null;
function register(kind: keyof typeof bus, cb: Handler): Promise<() => void> {
  const add = () => {
    bus[kind].add(cb);
    return () => void bus[kind].delete(cb);
  };
  return listenerGate ? listenerGate.then(add) : Promise.resolve(add());
}
const emit = (kind: keyof typeof bus, payload: unknown) =>
  [...bus[kind]].forEach((cb) => cb(payload as never));
const listenerCount = () => bus.output.size + bus.exit.size + bus.cwd.size;

const terms: FakeTerm[] = [];
class FakeTerm {
  cols = 100;
  rows = 30;
  options: Record<string, unknown> = { scrollback: 1000 };
  element: HTMLElement | undefined = undefined;
  textarea: HTMLTextAreaElement | undefined = undefined;
  unicode = { activeVersion: "6" };
  modes = { bracketedPasteMode: false };
  buffer = { active: { type: "normal" } };
  parser = { registerOscHandler: () => ({ dispose() {} }) };
  written: string[] = [];
  disposed = false;
  private dataHandler: ((d: string) => void) | null = null;
  constructor() {
    terms.push(this);
  }
  loadAddon() {}
  open() {}
  write(data: string, cb?: () => void) {
    this.written.push(data);
    if (cb) queueMicrotask(cb);
  }
  writeln() {}
  onData(handler: (d: string) => void) {
    this.dataHandler = handler;
    return { dispose: () => (this.dataHandler = null) };
  }
  type(data: string) {
    this.dataHandler?.(data);
  }
  attachCustomKeyEventHandler() {}
  refresh() {}
  clearTextureAtlas() {}
  scrollToBottom() {}
  clear() {}
  getSelection() {
    return "";
  }
  focus() {}
  dispose() {
    this.disposed = true;
  }
  /** Everything the pane wrote, as one string (mode resets included). */
  text() {
    return this.written.join("");
  }
}

vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerm }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@xterm/addon-image", () => ({ ImageAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/addon-serialize", () => ({ SerializeAddon: class {} }));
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

const pty = vi.hoisted(() => ({
  next: 0,
  create: [] as string[],
  closed: [] as string[],
  writes: [] as Array<[string, string]>,
  resizes: [] as Array<[string, number, number]>,
}));
vi.mock("../services/ptyService", () => {
  const closePty = vi.fn(async (id: string) => void pty.closed.push(id));
  return {
    isTauriAvailable: () => true,
    ptyService: {
      onPtyOutput: (cb: Handler) => register("output", cb),
      onPtyExit: (cb: Handler) => register("exit", cb),
      onPtyCwd: (cb: Handler) => register("cwd", cb),
      resizePty: vi.fn(
        async (id: string, c: number, r: number) => void pty.resizes.push([id, c, r])
      ),
      closePty,
      writeToPty: vi.fn(async (id: string, d: string) => void pty.writes.push([id, d])),
    },
    PtyService: {
      createPty: vi.fn(async () => {
        const id = `pty-${++pty.next}`;
        pty.create.push(id);
        return { id, pid: 1, shell_path: "sh", cwd: "/", cols: 100, rows: 30, status: "Connected" };
      }),
      closePty,
      writeToPty: vi.fn(async (id: string, d: string) => void pty.writes.push([id, d])),
      getPtyCwd: vi.fn(async () => null),
      ackOutput: vi.fn(async () => {}),
    },
  };
});
vi.mock("../services/terminalWindows", () => ({
  handoffFinish: vi.fn(),
  isSecondaryTerminalWindow: () => false,
}));

let roots: Root[] = [];
let resizeCallbacks: Array<() => void> = [];

beforeEach(() => {
  resizeCallbacks = [];
  globalThis.ResizeObserver = class {
    constructor(cb: () => void) {
      resizeCallbacks.push(cb);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, value: 400 });
  for (const set of Object.values(bus)) set.clear();
  listenerGate = null;
  terms.length = 0;
  pty.next = 0;
  pty.create.length = 0;
  pty.closed.length = 0;
  pty.writes.length = 0;
  pty.resizes.length = 0;
  roots = [];
});

afterEach(async () => {
  for (const r of roots) await act(async () => r.unmount());
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
});

const tick = (ms = 0) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

async function mountPane(sessionId: string, extra: Record<string, unknown> = {}) {
  const { TerminalView } = await import("../components/TerminalView");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const ref = createRef<import("../components/TerminalView").TerminalViewRef>();
  const onExit = vi.fn();
  const props = {
    ref,
    sessionId,
    visible: true,
    settings: { ...DEFAULT_SETTINGS },
    onSessionStatusChange: vi.fn(),
    onExit,
    ...extra,
  };
  await act(async () => root.render(createElement(TerminalView, props)));
  return {
    ref,
    onExit,
    term: terms[terms.length - 1],
    rerender: (more: Record<string, unknown>) =>
      act(async () => root.render(createElement(TerminalView, { ...props, ...more }))),
    unmount: async () => {
      await act(async () => root.unmount());
      roots = roots.filter((r) => r !== root);
    },
  };
}

/** Let the 60 ms deferred spawn and the output flush (rAF / 250 ms fallback) run. */
const settle = () => tick(320);

describe("TerminalView lifecycle", () => {
  it("registers its three PTY listeners once, starts one shell, and removes both on unmount", async () => {
    const pane = await mountPane("tab-1");
    await settle();
    expect(listenerCount()).toBe(3);
    expect(pty.create).toEqual(["pty-1"]);
    expect(pane.ref.current?.handoffSessionId()).toBe("pty-1");

    await pane.unmount();
    expect(listenerCount()).toBe(0);
    expect(pty.closed).toEqual(["pty-1"]);
    expect(pane.term.disposed).toBe(true);
  });

  it("does not leak listeners when unmounted before they were registered", async () => {
    let open!: () => void;
    listenerGate = new Promise<void>((r) => (open = r));
    const pane = await mountPane("tab-1");
    await pane.unmount();
    open();
    await tick();
    expect(listenerCount()).toBe(0);
    expect(pty.create).toEqual([]); // the shell never started: nobody would see its prompt
  });

  it("routes output and exits by session id across several panes", async () => {
    const a = await mountPane("tab-a");
    const b = await mountPane("tab-b");
    await settle();
    expect(pty.create).toEqual(["pty-1", "pty-2"]);

    emit("output", { id: "pty-1", data: "only-in-a" });
    emit("output", { id: "pty-2", data: "only-in-b" });
    await settle();
    expect(a.term.text()).toContain("only-in-a");
    expect(a.term.text()).not.toContain("only-in-b");
    expect(b.term.text()).toContain("only-in-b");
    expect(b.term.text()).not.toContain("only-in-a");

    emit("exit", { id: "pty-2", exit_code: 0 });
    await tick();
    expect(b.onExit).toHaveBeenCalledWith(0);
    expect(a.onExit).not.toHaveBeenCalled();
    // The exited pane no longer owns a session; the other one still does.
    expect(b.ref.current?.handoffSessionId()).toBeNull();
    expect(a.ref.current?.handoffSessionId()).toBe("pty-1");
  });

  it("sends typed input to its own session and drops a dead TUI's stray mouse report", async () => {
    const pane = await mountPane("tab-1");
    await settle();
    pane.term.type("ls\r");
    pane.term.type("\x1b[<35;10;5M");
    expect(pty.writes).toEqual([["pty-1", "ls\r"]]);
  });

  it("re-fits and resizes the PTY once per container resize burst", async () => {
    await mountPane("tab-1");
    await settle();
    pty.resizes.length = 0;
    const fire = resizeCallbacks[resizeCallbacks.length - 1];
    terms[0].cols = 120;
    fire();
    fire();
    await tick(200);
    expect(pty.resizes).toEqual([["pty-1", 120, 30]]);
  });

  it("captures its session for a page reload once it has one", async () => {
    const pane = await mountPane("tab-1", { visible: false });
    expect(pane.ref.current?.reloadCapture(1000)).toBeNull(); // hidden: no shell yet
    await pane.rerender({ visible: true });
    await settle();
    expect(pane.ref.current?.reloadCapture(1000)).toMatchObject({
      ptyId: "pty-1",
      cols: 100,
      rows: 30,
    });
  });

  it("a Retry (resetKey) ends the old shell before starting its replacement", async () => {
    const pane = await mountPane("tab-1");
    await settle();
    await pane.rerender({ resetKey: 1 });
    await settle();
    expect(pty.closed).toEqual(["pty-1"]);
    expect(pty.create).toEqual(["pty-1", "pty-2"]);
    expect(pane.ref.current?.handoffSessionId()).toBe("pty-2");
    // Still exactly one set of listeners for the pane.
    expect(listenerCount()).toBe(3);
  });
});
