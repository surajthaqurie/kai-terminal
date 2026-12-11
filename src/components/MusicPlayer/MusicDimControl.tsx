import { useEffect, useLayoutEffect, useRef, useState, type FC } from "react";
import { createPortal } from "react-dom";
import { Contrast } from "lucide-react";
import { DIM_MAX_PERCENT, DIM_MIN_PERCENT } from "./musicPanelPrefs";

/** Presets offered under the slider. */
const DIM_PRESETS = [25, 40, 60, 80, 100];
const POPOVER_WIDTH = 236;

interface MusicDimControlProps {
  /** The popover is open (owned by the panel: its Escape handler closes it first). */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isDimmed: boolean;
  dimPercent: number;
  /** Dim the player, optionally at a new level. */
  onEnable: (percent?: number) => void;
  onDisable: () => void;
  /** Changes when the panel's size changes, so the popover follows its button. */
  layoutKey: string;
}

/**
 * The header's dim button and its popover (on / off, level slider, presets). The popover is
 * portalled to <body> so it stays fully opaque while the panel behind it previews the dim level
 * live (a child can never be more opaque than its parent), and it is placed under its button. A
 * press outside the button and the popover closes it.
 */
export const MusicDimControl: FC<MusicDimControlProps> = ({
  open,
  onOpenChange,
  isDimmed,
  dimPercent,
  onEnable,
  onDisable,
  layoutKey,
}) => {
  // Wraps the trigger AND the popover: a press on the trigger must not count as an "outside"
  // press, or mousedown would close the popover and the click that follows reopen it.
  const groupRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState({ left: 0, top: 0, arrow: 109 });
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useEffect(() => {
    if (!open) return;
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (groupRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      onOpenChangeRef.current(false);
    };
    window.addEventListener("mousedown", handleOutsideClick);
    return () => window.removeEventListener("mousedown", handleOutsideClick);
  }, [open]);

  // Keep the popover under its button (the panel can be resized or the window changed).
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = groupRef.current?.getBoundingClientRect();
      if (!button) return;
      const center = button.left + button.width / 2;
      const left = Math.max(8, Math.min(window.innerWidth - POPOVER_WIDTH - 8, center - 113));
      setPos({ left, top: button.bottom + 8, arrow: center - left - 4.5 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, layoutKey]);

  return (
    <div className="music-dim-group" ref={groupRef}>
      <button
        type="button"
        className={`btn btn-icon ${isDimmed ? "music-control-active" : ""}`}
        onClick={() => onOpenChange(!open)}
        title={`Dim opacity (${dimPercent}%)${isDimmed ? " — On" : " — Off"}`}
        aria-label={`Dim player opacity (${dimPercent}%)`}
        aria-pressed={isDimmed}
      >
        <Contrast size={13} />
      </button>
      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="music-dim-popover"
            role="dialog"
            aria-label="Adjust dim opacity"
            style={
              {
                left: `${pos.left}px`,
                top: `${pos.top}px`,
                "--music-dim-arrow": `${pos.arrow}px`,
              } as React.CSSProperties
            }
            onClick={(e) => e.stopPropagation()}
          >
            <div className="music-dim-header">
              <div className="music-dim-title">
                <Contrast size={13} aria-hidden="true" />
                <span>Dim Opacity</span>
              </div>
              <div className="music-dim-toggle-switch" role="group" aria-label="Toggle dim opacity">
                <button
                  type="button"
                  className={`music-dim-toggle-btn ${!isDimmed ? "active" : ""}`}
                  onClick={onDisable}
                  aria-pressed={!isDimmed}
                  aria-label="Turn off dimming"
                >
                  Off
                </button>
                <button
                  type="button"
                  className={`music-dim-toggle-btn ${isDimmed ? "active active-on" : ""}`}
                  onClick={() => onEnable()}
                  aria-pressed={isDimmed}
                  aria-label="Turn on dimming"
                >
                  On
                </button>
              </div>
            </div>
            <div className="music-dim-body">
              <div className="music-dim-level-row">
                <span className="music-dim-level-label">Level</span>
                <span className="music-dim-val">{dimPercent}%</span>
              </div>
              <div className="music-dim-slider-row">
                <input
                  type="range"
                  min={DIM_MIN_PERCENT}
                  max={DIM_MAX_PERCENT}
                  step={5}
                  value={dimPercent}
                  onChange={(e) => onEnable(Number(e.target.value))}
                  className="music-dim-slider"
                  aria-label="Dim opacity percentage slider"
                />
              </div>
              <div className="music-dim-range-labels" aria-hidden="true">
                <span>{DIM_MIN_PERCENT}%</span>
                <span>{DIM_MAX_PERCENT}%</span>
              </div>
              <div className="music-dim-presets">
                {DIM_PRESETS.map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    className={`music-dim-preset-chip ${dimPercent === pct && isDimmed ? "active" : ""}`}
                    onClick={() => onEnable(pct)}
                  >
                    {pct}%
                  </button>
                ))}
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
};
