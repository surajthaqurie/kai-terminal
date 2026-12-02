// @vitest-environment jsdom
import { act, createElement, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalViewRef } from "../components/TerminalView";

/**
 * A pane's one-shot `initialCommand` (the dependency setup's Install buttons): the real
 * TerminalView types it into its shell once the shell's startup output has gone quiet,
 * exactly once. Harness copied from terminalViewFlowControl.test.tsx.
 */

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
  /** When true, write callbacks wait until `releaseWrites()` (xterm parsing slowly). */
  holdCallbacks = false;
  private held: Array<() => void> = [];
  constructor(opts?: Record<string, unknown>) {
    Object.assign(this.options, opts);
    terminals.push(this);
  }
  loadAddon() {}
  open() {}
  write(data: string, cb?: () => void) {
    this.written.push(data);
    if (!cb) return;
    if (this.holdCallbacks) this.held.push(cb);
    else queueMicrotask(cb);
  }
  releaseWrites() {
    const callbacks = this.held;
    this.held = [];
    callbacks.forEach((cb) => cb());
  }
  writeln(data: string) {
    this.written.push(`${data}\n`);
  }
  resize() {}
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

type Listener<T> = (payload: T) => void;
const outputListeners = new Set<Listener<{ id: string; data: string }>>();
const writeToPty = vi.fn(async (_id: string, _data: string) => {});
const ackOutput = vi.fn(async (_id: string, _bytes: number) => {});
const createPty = vi.fn(async () => ({
  id: "pty-1",
  pid: 1,
  shell_path: "sh",
  cwd: "/",
  cols: 80,
  rows: 24,
  status: "Connected",
}));

vi.mock("../services/ptyService", () => ({
  isTauriAvailable: () => true,
  ptyService: {
    onPtyOutput: async (cb: Listener<{ id: string; data: string }>) => {
      outputListeners.add(cb);
      return () => outputListeners.delete(cb);
    },
    onPtyExit: async () => () => {},
    onPtyCwd: async () => () => {},
    resizePty: vi.fn(async () => {}),
    closePty: vi.fn(async () => {}),
  },
  PtyService: {
    createPty: (...args: unknown[]) => (createPty as (...a: unknown[]) => unknown)(...args),
    closePty: vi.fn(async () => {}),
    writeToPty: (id: string, data: string) => writeToPty(id, data),
    getPtyCwd: vi.fn(async () => null),
    ackOutput: (id: string, bytes: number) => ackOutput(id, bytes),
  },
}));
vi.mock("../services/terminalWindows", () => ({
  handoffFinish: vi.fn(),
  isSecondaryTerminalWindow: () => false,
}));

const emit = (data: string, id = "pty-1") =>
  act(async () => outputListeners.forEach((l) => l({ id, data })));
const tick = (ms = 0) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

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
  writeToPty.mockClear();
  createPty.mockClear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await act(async () => root.unmount());
  host.remove();
});

async function mount(initialCommand?: string, resetKey = 0) {
  const { TerminalView } = await import("../components/TerminalView");
  const ref = createRef<TerminalViewRef>();
  await act(async () => {
    root.render(
      createElement(TerminalView, {
        ref,
        sessionId: "pane-1",
        visible: true,
        initialCommand,
        resetKey,
        onSessionStatusChange: vi.fn(),
        onExit: vi.fn(),
      })
    );
  });
  await tick(150); // spawn timer + create_pty
  return ref;
}

const typed = () => writeToPty.mock.calls.filter(([, d]) => d.endsWith("\r"));

describe("TerminalView types a pane's initial command", () => {
  it("waits for the prompt, then types the command once", async () => {
    await mount("winget install --id Git.Git");
    expect(createPty).toHaveBeenCalledTimes(1);
    expect(typed()).toEqual([]);

    await emit("PS C:\\Users\\me> ");
    await tick(150);
    expect(typed()).toEqual([]); // the prompt has not been quiet long enough yet

    await tick(500);
    expect(typed()).toEqual([["pty-1", "winget install --id Git.Git\r"]]);

    await emit("more output");
    await tick(600);
    expect(typed()).toHaveLength(1);
  });

  it("types nothing for an ordinary pane", async () => {
    await mount();
    await emit("$ ");
    await tick(600);
    expect(typed()).toEqual([]);
  });
});
