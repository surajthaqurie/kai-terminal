import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { canFitPane, createPtySizeSync, watchPaneLayout } from "../components/terminalFit";

describe("createPtySizeSync (PTY learns every grid change exactly once)", () => {
  const setup = () => {
    const sent: Array<[string, number, number]> = [];
    const sync = createPtySizeSync((id, cols, rows) => sent.push([id, cols, rows]));
    return { sent, sync };
  };

  it("sends a changed grid and skips a repeat of it", () => {
    const { sent, sync } = setup();
    expect(sync.push("a", 120, 30)).toBe(true);
    expect(sync.push("a", 120, 30)).toBe(false);
    expect(sync.push("a", 120, 40)).toBe(true);
    expect(sent).toEqual([
      ["a", 120, 30],
      ["a", 120, 40],
    ]);
  });

  it("does not resend the spawn grid, but does send a change made during the spawn", () => {
    // The shell was spawned at 80x24; the window grew to 150x45 while the
    // async spawn was in flight (no backend id yet, so that resize was lost).
    const { sent, sync } = setup();
    sync.spawned("a", 80, 24);
    expect(sync.push("a", 80, 24)).toBe(false);
    expect(sync.push("a", 150, 45)).toBe(true);
    expect(sent).toEqual([["a", 150, 45]]);
  });

  it("treats a respawned shell (new id, same grid) as needing the size", () => {
    const { sent, sync } = setup();
    sync.push("a", 100, 30);
    expect(sync.push("b", 100, 30)).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("skips when there is no live session or the grid is empty", () => {
    const { sent, sync } = setup();
    expect(sync.push(null, 100, 30)).toBe(false);
    expect(sync.push("a", 0, 30)).toBe(false);
    expect(sync.push("a", 100, 0)).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe("canFitPane (never size a shell from a hidden tab)", () => {
  const box = { clientWidth: 1200, clientHeight: 700 };

  it("fits a visible pane that has a layout box", () => {
    expect(canFitPane(true, box)).toBe(true);
  });

  it("refuses a hidden tab even if its container still reports a size", () => {
    expect(canFitPane(false, box)).toBe(false);
  });

  it("refuses a pane whose container collapsed to nothing (display:none ancestor)", () => {
    expect(canFitPane(true, { clientWidth: 0, clientHeight: 0 })).toBe(false);
    expect(canFitPane(true, { clientWidth: 1200, clientHeight: 0 })).toBe(false);
    expect(canFitPane(true, { clientWidth: 0, clientHeight: 700 })).toBe(false);
  });

  it("refuses before the container is mounted", () => {
    expect(canFitPane(true, null)).toBe(false);
  });
});

describe("TerminalView keeps the PTY grid in sync with xterm", () => {
  const source = readFileSync(resolve(__dirname, "../components/TerminalView.tsx"), "utf8");

  it("pushes the PTY size after a settings (font) refit", () => {
    const effect = source.slice(source.indexOf("// React to settings changes dynamically"));
    const body = effect.slice(0, effect.indexOf("}, [settings]);"));
    // Only a change of cell metrics (font family / size / line height) needs it; see
    // terminalViewRendering.test.tsx for the behaviour.
    expect(body).toContain("if (change.refit && fitWhenShown()) pushPtySize(term)");
  });

  it("re-syncs the PTY right after spawn, since resizes during the spawn are dropped", () => {
    // `markLive` is how both a new and a moved shell go live.
    const start = source.indexOf("const markLive = ");
    const body = source.slice(start, source.indexOf('onStatusRef.current?.("connected")', start));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain("ptySizeSyncRef.current?.spawned(id, cols, rows)");
    expect(body).toContain("fitWhenShown()) pushPtySize(term)");
  });

  it("routes the imperative refit through the de-duplicating push", () => {
    const start = source.indexOf("refit: () => {");
    const body = source.slice(start, source.indexOf("copySelection:", start));
    expect(body).toContain("if (fitWhenShown()) pushPtySize(term)");
    expect(body).not.toContain("resizePty");
  });

  it("repaints when a GPU context is lost, so an idle tab does not stay blank", () => {
    // The renderer code moved to gpuRenderer.ts (which has its own behavioural tests).
    const gpu = readFileSync(resolve(__dirname, "../components/gpuRenderer.ts"), "utf8");
    const start = gpu.indexOf("addon.onContextLoss(");
    const body = gpu.slice(start, gpu.indexOf("term.loadAddon(addon)", start));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain("requestAnimationFrame");
    expect(body).toContain("term.refresh(0, Math.max(0, term.rows - 1))");
  });

  it("rebuilds the glyph atlas on every tab show, before it paints", () => {
    const start = source.indexOf("const hiddenAt = hiddenAtRef.current;");
    const body = source.slice(start, source.indexOf("fitAddonRef.current?.fit();", start));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain("clearTextureAtlas()");
    // Not gated on idle time: a quick flip can also return a stale atlas.
    expect(body).not.toContain("if (wasIdle)");
    // Consumed before the first-show early return, so a pane that mounted hidden is not "idle".
    expect(body.indexOf("hiddenAtRef.current = null")).toBeLessThan(body.indexOf("initPtySession"));
  });

  it("re-fits and repaints once more after the first paint of a re-shown tab", () => {
    const start = source.indexOf("// Safety pass after the first paint");
    const body = source.slice(start, source.indexOf("}, [visible]);", start));
    expect(start).toBeGreaterThan(-1);
    expect(body).toContain("requestAnimationFrame");
    expect(body).toContain("if (fitWhenShown()) pushPtySize(term)");
    expect(body).toContain("cancelAnimationFrame(settle)");
    // Quick tab flips must not pay for a second full repaint.
    expect(body.indexOf("if (!wasIdle) return;")).toBeLessThan(
      body.indexOf("requestAnimationFrame")
    );
  });

  it("watches its container and fonts for the pane's lifetime (see watchPaneLayout below)", () => {
    expect(source).toContain("const stopLayoutWatch = watchPaneLayout(containerRef.current, {");
    const cleanup = source.slice(source.indexOf("// Clean disposal on unmount"));
    expect(cleanup).toContain("stopLayoutWatch();");
  });
});

describe("watchPaneLayout (container resizes and late web fonts re-fit the pane)", () => {
  /** The ResizeObserver the watcher created, so the test can fire it. */
  let observers: Array<{ fire: () => void; disconnected: boolean; observed: Element[] }>;

  beforeEach(() => {
    vi.useFakeTimers();
    observers = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private entry: { fire: () => void; disconnected: boolean; observed: Element[] };
        constructor(cb: () => void) {
          this.entry = { fire: cb, disconnected: false, observed: [] };
          observers.push(this.entry);
        }
        observe(el: Element) {
          this.entry.observed.push(el);
        }
        disconnect() {
          this.entry.disconnected = true;
        }
      }
    );
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A FontFaceSet stand-in: `ready` resolves when the test says, `loadingdone` fires on demand. */
  function fakeFonts() {
    const listeners = new Set<() => void>();
    let resolveReady!: () => void;
    return {
      ready: new Promise<void>((r) => (resolveReady = r)),
      addEventListener: (_t: "loadingdone", l: () => void) => void listeners.add(l),
      removeEventListener: (_t: "loadingdone", l: () => void) => void listeners.delete(l),
      loadingDone: () => listeners.forEach((l) => l()),
      resolveReady: () => resolveReady(),
      listenerCount: () => listeners.size,
    };
  }

  it("re-fits once per burst of container size changes, after it settles", () => {
    const resized = vi.fn();
    const el = {} as Element;
    watchPaneLayout(el, { resized, fontsLoaded: vi.fn() }, undefined, 150);
    expect(observers[0].observed).toEqual([el]);

    observers[0].fire();
    observers[0].fire();
    observers[0].fire();
    vi.advanceTimersByTime(149);
    expect(resized).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(resized).toHaveBeenCalledTimes(1);

    observers[0].fire();
    vi.advanceTimersByTime(150);
    expect(resized).toHaveBeenCalledTimes(2);
  });

  it("re-measures when fonts finish loading, at start-up and later", async () => {
    const fontsLoaded = vi.fn();
    const fonts = fakeFonts();
    watchPaneLayout({} as Element, { resized: vi.fn(), fontsLoaded }, fonts);
    fonts.resolveReady();
    await Promise.resolve();
    expect(fontsLoaded).toHaveBeenCalledTimes(1);
    fonts.loadingDone();
    expect(fontsLoaded).toHaveBeenCalledTimes(2);
  });

  it("stops everything on unmount: no pending re-fit, no font listener, observer disconnected", async () => {
    const resized = vi.fn();
    const fontsLoaded = vi.fn();
    const fonts = fakeFonts();
    const stop = watchPaneLayout({} as Element, { resized, fontsLoaded }, fonts);
    observers[0].fire(); // a re-fit is pending
    stop();
    vi.advanceTimersByTime(1000);
    fonts.resolveReady(); // fonts landing after unmount
    await Promise.resolve();
    fonts.loadingDone();
    expect(resized).not.toHaveBeenCalled();
    expect(fontsLoaded).not.toHaveBeenCalled();
    expect(observers[0].disconnected).toBe(true);
    expect(fonts.listenerCount()).toBe(0);
  });
});
