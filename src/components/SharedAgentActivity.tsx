import { FC, useEffect, useId, useRef, useState } from "react";
import { Palette, RotateCcw } from "lucide-react";
import {
  ACTIVITY_LABELS,
  resetActivityColors,
  setActivityColor,
  useActivityColors,
  type ActivityKind,
  type ActivityState,
} from "../services/sharedAgentColors";

/**
 * The activity dot: blue-ish while this PC shares, green-ish while it is
 * connected to another PC, blinking between the two when both. The colours
 * follow the person's choice (see {@link ActivityColorsButton}).
 */
export const ActivityDot: FC<{ state: ActivityState | null; className?: string }> = ({
  state,
  className = "",
}) =>
  state ? (
    <span
      className={`sa-activity sa-activity-${state} ${className}`.trim()}
      role="img"
      aria-label={ACTIVITY_LABELS[state]}
      title={ACTIVITY_LABELS[state]}
    />
  ) : null;

/** The theme's own colour for a kind, as #rrggbb (what the picker shows before a choice). */
function themeColor(kind: ActivityKind): string {
  if (typeof document === "undefined") return "#000000";
  const token = kind === "share" ? "--color-info" : "--color-success";
  const probe = document.createElement("span");
  probe.style.color = `var(${token})`;
  probe.style.display = "none";
  document.body.appendChild(probe);
  const rgb = getComputedStyle(probe).color;
  probe.remove();
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(rgb);
  if (!m) return kind === "share" ? "#3a96dd" : "#16c60c";
  return `#${[m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, "0")).join("")}`;
}

const ROWS: { kind: ActivityKind; label: string; hint: string }[] = [
  { kind: "share", label: "Sharing", hint: "This PC shares its agents" },
  { kind: "use", label: "Using", hint: "Connected to another PC's agent" },
];

/**
 * "Status colours": a small popover with a colour picker for each state, a
 * preview of the blinking "both" dot, and Reset. Changes apply at once,
 * everywhere the dot is shown, and are remembered.
 */
export const ActivityColorsButton: FC = () => {
  const colors = useActivityColors();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      buttonRef.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const custom = Boolean(colors.share || colors.use);

  return (
    <div className="sa-colors" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-secondary btn-small sa-ghost"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="Status colours"
        onClick={() => setOpen((o) => !o)}
      >
        <Palette size={13} aria-hidden="true" />
        <span>Colours</span>
      </button>
      {open && (
        <div className="sa-colors-pop" role="dialog" aria-labelledby={titleId}>
          <div className="sa-colors-head">
            <h5 id={titleId}>Status colours</h5>
            <span className="sa-muted">The dot on AI CLI Providers and on these tabs</span>
          </div>
          {ROWS.map(({ kind, label, hint }) => {
            const value = colors[kind] || themeColor(kind);
            const inputId = `${titleId}-${kind}`;
            return (
              <div key={kind} className="sa-colors-row">
                <ActivityDot state={kind} />
                <label htmlFor={inputId} className="sa-grow">
                  <span className="sa-colors-label">{label}</span>
                  <span className="sa-muted sa-block">{hint}</span>
                </label>
                <span className="sa-colors-value sa-mono">
                  {colors[kind] ? colors[kind] : "Theme"}
                </span>
                <input
                  id={inputId}
                  type="color"
                  className="sa-colors-input"
                  value={value}
                  aria-label={`${label} colour`}
                  onChange={(e) => setActivityColor(kind, e.target.value)}
                />
              </div>
            );
          })}
          <div className="sa-colors-row sa-colors-both">
            <ActivityDot state="both" />
            <span className="sa-grow">
              <span className="sa-colors-label">Both</span>
              <span className="sa-muted sa-block">Sharing and using: blinks between the two</span>
            </span>
          </div>
          <div className="sa-colors-foot">
            <button
              type="button"
              className="btn btn-secondary btn-small sa-ghost"
              onClick={resetActivityColors}
              disabled={!custom}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>Use theme colours</span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
