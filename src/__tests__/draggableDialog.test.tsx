// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useRef } from "react";
import { createRoot, Root } from "react-dom/client";
import { useDraggableDialog, type DraggableDialogOptions } from "../hooks/useDraggableDialog";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = "test.dialog.placement";
// The dialog sits centred: 600x400 in a 1000x800 window, so its resting spot is (200, 200).
const W = 600;
const H = 400;
const BASE = { left: 200, top: 200 };

let dialogOptions: DraggableDialogOptions = {};

function Dialog() {
  const ref = useRef<HTMLDivElement | null>(null);
  useDraggableDialog(ref, KEY, true, dialogOptions);
  return (
    <div ref={ref} className="dialog">
      <div className="modal-header">Title</div>
    </div>
  );
}

let host: HTMLDivElement;
let root: Root;
let dialog: HTMLElement;
let header: HTMLElement;

const offset = (el: HTMLElement = dialog) => {
  const [x = "0", y = "0"] = (el.style.translate || "0px 0px").split(" ");
  return { x: parseFloat(x), y: parseFloat(y) };
};

/** A fake layout: the rect follows the CSS translate the hook sets. */
function fakeLayout() {
  const proto = HTMLElement.prototype;
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => W });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => H });
  Element.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const t = this.classList.contains("dialog") ? offset(this) : { x: 0, y: 0 };
    const left = BASE.left + t.x;
    const top = BASE.top + t.y;
    return {
      left,
      top,
      right: left + W,
      bottom: top + H,
      width: W,
      height: H,
      x: left,
      y: top,
      toJSON() {},
    };
  };
  proto.setPointerCapture = () => {};
}

const drag = (dx: number, dy: number) =>
  act(async () => {
    const opts = { bubbles: true, button: 0, pointerId: 1 };
    header.dispatchEvent(new PointerEvent("pointerdown", { ...opts, clientX: 0, clientY: 0 }));
    header.dispatchEvent(new PointerEvent("pointermove", { ...opts, clientX: dx, clientY: dy }));
    header.dispatchEvent(new PointerEvent("pointerup", { ...opts, clientX: dx, clientY: dy }));
  });

const mount = async () => {
  await act(async () => root.render(<Dialog />));
  dialog = host.querySelector(".dialog")!;
  header = host.querySelector(".modal-header")!;
};

beforeEach(async () => {
  Object.assign(window, { innerWidth: 1000, innerHeight: 800 });
  // jsdom has no PointerEvent: a MouseEvent with a pointerId is enough here.
  if (typeof PointerEvent === "undefined") {
    (globalThis as Record<string, unknown>).PointerEvent = class extends MouseEvent {
      pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 0;
      }
    };
  }
  localStorage.clear();
  dialogOptions = {};
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  // Set up the layout before mounting so the first clamp sees it.
  fakeLayout();
  await mount();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("useDraggableDialog keeps the dialog on screen", () => {
  it("stops at the right and bottom edges, so the header and its close button stay visible", async () => {
    await drag(5000, 5000);
    const { x, y } = offset();
    expect(BASE.left + x + W).toBeLessThanOrEqual(1000);
    expect(BASE.top + y + H).toBeLessThanOrEqual(800);
  });

  it("stops at the left and top edges", async () => {
    await drag(-5000, -5000);
    const { x, y } = offset();
    expect(BASE.left + x).toBeGreaterThanOrEqual(0);
    expect(BASE.top + y).toBeGreaterThanOrEqual(0);
  });

  it("pulls the dialog back in when the window shrinks", async () => {
    await drag(150, 0);
    Object.assign(window, { innerWidth: 700 });
    await act(async () => window.dispatchEvent(new Event("resize")));
    expect(BASE.left + offset().x + W).toBeLessThanOrEqual(700);
  });

  it("double-click on the header glides it back to the centre at its usual size and forgets the spot", async () => {
    vi.useFakeTimers();
    try {
      await drag(120, 60);
      dialog.style.width = "420px";
      expect(offset()).toEqual({ x: 120, y: 60 });
      await act(async () => {
        header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      expect(offset()).toEqual({ x: 0, y: 0 });
      expect(dialog.style.width).toBe("");
      expect(dialog.classList.contains("is-resetting")).toBe(true);
      expect(localStorage.getItem(KEY)).toBeNull();
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(dialog.classList.contains("is-resetting")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a double-click on a header button does not reset it", async () => {
    const button = document.createElement("button");
    header.appendChild(button);
    await drag(80, 40);
    await act(async () => {
      button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    expect(offset()).toEqual({ x: 80, y: 40 });
  });

  it("a press on a header field never starts a drag", async () => {
    const input = document.createElement("input");
    header.appendChild(input);
    await act(async () => {
      const opts = { bubbles: true, button: 0, pointerId: 2 };
      input.dispatchEvent(new PointerEvent("pointerdown", { ...opts, clientX: 0, clientY: 0 }));
      header.dispatchEvent(new PointerEvent("pointermove", { ...opts, clientX: 90, clientY: 90 }));
      header.dispatchEvent(new PointerEvent("pointerup", { ...opts, clientX: 90, clientY: 90 }));
    });
    expect(offset()).toEqual({ x: 0, y: 0 });
  });

  it("brings back a placement that was saved off screen, and remembers the fix", async () => {
    await act(async () => root.unmount());
    localStorage.setItem(KEY, JSON.stringify({ x: 4000, y: 0 }));
    root = createRoot(host);
    await mount();
    expect(BASE.left + offset().x + W).toBeLessThanOrEqual(1000);
    expect(JSON.parse(localStorage.getItem(KEY)!).x).toBe(offset().x);
  });
});

describe("useDraggableDialog with a self-sized dialog (the music player)", () => {
  const remount = async (options: DraggableDialogOptions) => {
    await act(async () => root.unmount());
    dialogOptions = options;
    root = createRoot(host);
    await mount();
  };

  it("gets no corner resize, and a double-click moves it back without touching its size", async () => {
    vi.useFakeTimers();
    try {
      await remount({ ownSize: true });
      expect(dialog.classList.contains("is-self-sized")).toBe(true);
      dialog.style.width = "320px";
      await drag(-100, -50);
      expect(JSON.parse(localStorage.getItem(KEY)!)).toEqual({ x: -100, y: -50 });
      await act(async () => {
        header.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
      });
      expect(offset()).toEqual({ x: 0, y: 0 });
      expect(dialog.style.width).toBe("320px");
      expect(localStorage.getItem(KEY)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the given margins: flush on the right, clear of a bottom bar", async () => {
    await remount({ ownSize: true, margin: { right: 0, bottom: 30 } });
    await drag(5000, 5000);
    const { x, y } = offset();
    expect(BASE.left + x + W).toBe(1000);
    expect(BASE.top + y + H).toBe(800 - 30);
  });
});
