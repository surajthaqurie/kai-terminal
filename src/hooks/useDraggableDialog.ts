import { RefObject, useEffect } from "react";

interface Placement {
  x: number;
  y: number;
  width?: string;
  height?: string;
}

const NARROW = "(max-width: 600px)";
/** Gap kept between the dialog and the window's edges. */
const EDGE_PX = 8;
/** Length of the glide back to the centre on a header double-click (see `.is-resetting`). */
const RESET_MS = 240;
/** Header parts that keep their own pointer behaviour (never start a drag or a reset). */
const INTERACTIVE = "button, a, input, select, textarea, [contenteditable]";

function readPlacement(key: string): Placement | null {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "null") as Partial<Placement> | null;
    if (!raw || !Number.isFinite(raw.x) || !Number.isFinite(raw.y)) return null;
    return {
      x: raw.x as number,
      y: raw.y as number,
      width: typeof raw.width === "string" ? raw.width : undefined,
      height: typeof raw.height === "string" ? raw.height : undefined,
    };
  } catch {
    return null;
  }
}

function savePlacement(key: string, p: Placement): void {
  try {
    if (!p.x && !p.y && !p.width && !p.height) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(p));
  } catch {
    // Not remembered (storage off): it still moves for this session.
  }
}

/**
 * Lets a dialog be moved by its header and resized from its corner, and
 * remembers where it was left.
 *
 * - Drag the header (not its buttons) to move it; it always stays fully
 *   inside the window (or, if larger, with its header on screen).
 * - Resize from the bottom-right corner (CSS `resize`, see `.is-movable`).
 * - Double-click the header (anywhere but its buttons and fields) to put it back
 *   in the middle at its usual size, with a short glide; the spot is forgotten.
 * - Keyboard: focus the header, then Alt+arrows (Alt+Shift for bigger steps).
 *
 * The offset uses the CSS `translate` property, so an opening `transform`
 * animation still plays. Nothing moves on narrow (phone-width) windows.
 */
export function useDraggableDialog(
  dialogRef: RefObject<HTMLElement | null>,
  storageKey: string,
  /** False while the dialog is not rendered (closed). */
  enabled = true
): void {
  useEffect(() => {
    if (!enabled) return;
    const dialog = dialogRef.current;
    const handle = dialog?.querySelector<HTMLElement>(".modal-header");
    if (!dialog || !handle) return;
    const narrow = window.matchMedia?.(NARROW);
    if (narrow?.matches) return;

    const saved = readPlacement(storageKey);
    let x = saved?.x ?? 0;
    let y = saved?.y ?? 0;
    if (saved?.width) dialog.style.width = saved.width;
    if (saved?.height) dialog.style.height = saved.height;

    dialog.classList.add("is-movable");
    handle.classList.add("is-drag-handle");
    handle.tabIndex = 0;
    handle.title = "Drag to move · double-click to reset";
    handle.setAttribute(
      "aria-description",
      "Alt and the arrow keys move this window. Double-click to put it back."
    );

    // The offset currently on screen; x / y may already hold the next one.
    let shownX = 0;
    let shownY = 0;
    const place = () => {
      dialog.style.translate = x || y ? `${x}px ${y}px` : "";
      shownX = x;
      shownY = y;
    };
    /**
     * Keeps the whole dialog inside the window, so its header and close button
     * can never be dragged (or resized) out of sight. When the window is too
     * small for it, the top-left corner wins: the header stays reachable.
     */
    const clamp = () => {
      const r = dialog.getBoundingClientRect();
      // Layout size, not the on-screen rect: the opening scale animation shrinks
      // the rect around its centre for a moment.
      const w = dialog.offsetWidth || r.width;
      const h = dialog.offsetHeight || r.height;
      // Where it sits with no offset (the rect still shows the offset on screen).
      const left = r.left - (w - r.width) / 2 - shownX;
      const top = r.top - (h - r.height) / 2 - shownY;
      const fit = (v: number, start: number, size: number, room: number) =>
        Math.max(Math.min(v, room - EDGE_PX - size - start), EDGE_PX - start);
      x = fit(x, left, w, innerWidth);
      y = fit(y, top, h, innerHeight);
    };
    const save = () =>
      savePlacement(storageKey, {
        x,
        y,
        width: dialog.style.width || undefined,
        height: dialog.style.height || undefined,
      });
    // A placement saved off screen (smaller window, other monitor, older
    // version) is pulled back in and the fixed spot remembered.
    clamp();
    place();
    if (saved && (x !== saved.x || y !== saved.y)) save();

    let start: { px: number; py: number; x: number; y: number; id: number } | null = null;
    let resetTimer: ReturnType<typeof setTimeout> | undefined;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 || (e.target as HTMLElement).closest(INTERACTIVE)) return;
      start = { px: e.clientX, py: e.clientY, x, y, id: e.pointerId };
      handle.setPointerCapture(e.pointerId);
      dialog.classList.add("is-dragging");
    };
    const onMove = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      x = start.x + e.clientX - start.px;
      y = start.y + e.clientY - start.py;
      clamp();
      place();
    };
    const onUp = (e: PointerEvent) => {
      if (!start || e.pointerId !== start.id) return;
      start = null;
      dialog.classList.remove("is-dragging");
      save();
    };
    const onDouble = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest(INTERACTIVE)) return;
      e.preventDefault();
      // A double-click also ends any drag the first press started.
      if (start) {
        try {
          handle.releasePointerCapture(start.id);
        } catch {
          // Already released.
        }
        start = null;
        dialog.classList.remove("is-dragging");
      }
      // Glide home (CSS `.is-resetting`; instant with reduced motion).
      dialog.classList.add("is-resetting");
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => dialog.classList.remove("is-resetting"), RESET_MS);
      x = 0;
      y = 0;
      dialog.style.width = "";
      dialog.style.height = "";
      place();
      save();
    };
    // The second press of a double-click would select the title text: keep it unselected.
    const onMouseDown = (e: MouseEvent) => {
      if (e.detail > 1 && !(e.target as HTMLElement).closest(INTERACTIVE)) e.preventDefault();
    };
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.target !== handle) return;
      const step = e.shiftKey ? 64 : 16;
      const move: Record<string, [number, number]> = {
        ArrowLeft: [-step, 0],
        ArrowRight: [step, 0],
        ArrowUp: [0, -step],
        ArrowDown: [0, step],
      };
      const d = move[e.key];
      if (!d) return;
      e.preventDefault();
      x += d[0];
      y += d[1];
      clamp();
      place();
      save();
    };
    // A resize from the corner stays on screen and is remembered.
    const resized =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            // Mid-drag the move handler clamps; mid-reset the size is going back to normal.
            if (start || dialog.classList.contains("is-resetting")) return;
            clamp();
            place();
            if (dialog.style.width || dialog.style.height) save();
          });
    const onWindowResize = () => {
      clamp();
      place();
    };

    handle.addEventListener("pointerdown", onDown);
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
    handle.addEventListener("dblclick", onDouble);
    handle.addEventListener("mousedown", onMouseDown);
    handle.addEventListener("keydown", onKey);
    window.addEventListener("resize", onWindowResize);
    resized?.observe(dialog);
    return () => {
      clearTimeout(resetTimer);
      dialog.classList.remove("is-resetting", "is-dragging");
      handle.removeEventListener("mousedown", onMouseDown);
      handle.removeEventListener("pointerdown", onDown);
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("dblclick", onDouble);
      handle.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onWindowResize);
      resized?.disconnect();
    };
  }, [dialogRef, storageKey, enabled]);
}
