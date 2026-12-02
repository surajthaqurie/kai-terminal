import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { hexToHsv, hsvToHex, normalizeHex, type Hsv } from "../services/colorMath";
import { Button } from "./ui";

const RECENT_KEY = "kai.tabColor.recent";
const RECENT_MAX = 6;

/** Custom colours used before, newest first (empty when storage is unavailable). */
export function loadRecentTabColors(): string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(raw)
      ? raw.flatMap((c) => (typeof c === "string" && normalizeHex(c) ? [normalizeHex(c)!] : []))
      : [];
  } catch {
    return [];
  }
}

export function rememberTabColor(hex: string): void {
  try {
    const next = [hex, ...loadRecentTabColors().filter((c) => c !== hex)].slice(0, RECENT_MAX);
    localStorage.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage blocked: the recent row just stays empty.
  }
}

interface TabColorPickerProps {
  /** Colour the picker starts on. */
  initial: string;
  /** Every change while choosing, so the tab can show it live. */
  onPreview: (hex: string) => void;
  onApply: (hex: string) => void;
  onCancel: () => void;
  /** Set while a drag is in progress, so a release outside the menu does not close it. */
  draggingRef: { current: boolean };
}

const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

/**
 * Kai's own colour picker, shown inside the tab menu. The system colour dialog it replaces
 * opened in the window's corner on Windows, wherever the input was placed.
 */
export function TabColorPicker({
  initial,
  onPreview,
  onApply,
  onCancel,
  draggingRef,
}: TabColorPickerProps) {
  const [hsv, setHsvState] = useState<Hsv>(() => hexToHsv(initial));
  const [text, setText] = useState(() => hsvToHex(hexToHsv(initial)));
  const [recent] = useState(loadRecentTabColors);
  const hex = hsvToHex(hsv);
  const svRef = useRef<HTMLDivElement | null>(null);
  const hueRef = useRef<HTMLDivElement | null>(null);

  const setHsv = (next: Hsv, fromText = false) => {
    setHsvState(next);
    const h = hsvToHex(next);
    if (!fromText) setText(h);
    onPreview(h);
  };

  /** Pointer drag on the square or the hue bar: `apply` gets the position as 0..1 fractions. */
  const startDrag = (
    e: PointerEvent<HTMLDivElement>,
    el: HTMLDivElement | null,
    apply: (x: number, y: number) => void
  ) => {
    if (!el || e.button !== 0) return;
    e.preventDefault();
    el.focus();
    draggingRef.current = true;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      // Not supported (tests): the drag still works while the pointer stays on the element.
    }
    const move = (x: number, y: number) => {
      const r = el.getBoundingClientRect();
      apply(clamp01((x - r.left) / (r.width || 1)), clamp01((y - r.top) / (r.height || 1)));
    };
    move(e.clientX, e.clientY);
    const onMove = (ev: globalThis.PointerEvent) => move(ev.clientX, ev.clientY);
    const onUp = () => {
      el.removeEventListener("pointermove", onMove);
      el.removeEventListener("pointerup", onUp);
      el.removeEventListener("pointercancel", onUp);
      // The click that follows a release must not count as "clicked outside the menu".
      setTimeout(() => (draggingRef.current = false), 0);
    };
    el.addEventListener("pointermove", onMove);
    el.addEventListener("pointerup", onUp);
    el.addEventListener("pointercancel", onUp);
  };

  const [h, s, v] = hsv;
  const nudge = (e: KeyboardEvent, axis: "sv" | "hue") => {
    const step = e.shiftKey ? 0.1 : 0.02;
    let next: Hsv | null = null;
    if (axis === "hue") {
      if (e.key === "ArrowRight" || e.key === "ArrowUp") next = [(h + step * 360) % 360, s, v];
      if (e.key === "ArrowLeft" || e.key === "ArrowDown")
        next = [(h - step * 360 + 360) % 360, s, v];
    } else {
      if (e.key === "ArrowRight") next = [h, clamp01(s + step), v];
      if (e.key === "ArrowLeft") next = [h, clamp01(s - step), v];
      if (e.key === "ArrowUp") next = [h, s, clamp01(v + step)];
      if (e.key === "ArrowDown") next = [h, s, clamp01(v - step)];
    }
    if (!next) return;
    e.preventDefault();
    setHsv(next);
  };

  const valid = normalizeHex(text) !== null;

  return (
    <div className="tab-color-picker">
      <div
        ref={svRef}
        className="tab-color-sv"
        style={{ "--picker-hue": h } as CSSProperties}
        role="slider"
        tabIndex={0}
        aria-label="Saturation and brightness"
        aria-valuetext={hex}
        onPointerDown={(e) => startDrag(e, svRef.current, (x, y) => setHsv([h, x, 1 - y]))}
        onKeyDown={(e) => nudge(e, "sv")}
      >
        <span
          className="tab-color-knob"
          style={{ left: `${s * 100}%`, top: `${(1 - v) * 100}%`, background: hex }}
        />
      </div>
      <div
        ref={hueRef}
        className="tab-color-hue"
        role="slider"
        tabIndex={0}
        aria-label="Hue"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(h)}
        onPointerDown={(e) => startDrag(e, hueRef.current, (x) => setHsv([x * 360, s, v]))}
        onKeyDown={(e) => nudge(e, "hue")}
      >
        <span
          className="tab-color-knob"
          style={{ left: `${(h / 360) * 100}%`, background: `hsl(${h} 100% 50%)` }}
        />
      </div>
      <input
        type="text"
        className={`text-input tab-color-hex${valid ? "" : " invalid"}`}
        value={text}
        maxLength={7}
        spellCheck={false}
        aria-label="Hex colour"
        aria-invalid={!valid}
        onChange={(e) => {
          setText(e.target.value);
          const norm = normalizeHex(e.target.value);
          if (norm) setHsv(hexToHsv(norm), true);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && valid) {
            e.preventDefault();
            onApply(hex);
          }
        }}
      />
      {recent.length > 0 && (
        <div className="tab-color-recent">
          <span>Recent</span>
          {recent.map((c) => (
            <button
              key={c}
              type="button"
              className={`tab-color-swatch${c === hex ? " selected" : ""}`}
              style={{ backgroundColor: c }}
              title={c}
              aria-label={`Recent colour ${c}`}
              onClick={() => setHsv(hexToHsv(c))}
            />
          ))}
        </div>
      )}
      <div className="tab-color-actions">
        <Button size="sm" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" variant="primary" disabled={!valid} onClick={() => onApply(hex)}>
          Apply
        </Button>
      </div>
    </div>
  );
}
