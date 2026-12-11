import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  PANEL_SIZE,
  loadExpanded,
  loadPanelHeight,
  loadPanelWidth,
  resizedPanel,
  savePanelSize,
  type ResizeEdge,
} from "./musicPanelPrefs";

/**
 * The music panel's size: its resize grips (left edge, top edge, corner), the expand / restore
 * button, and remembering the result. Independent of playback: nothing here touches the player.
 *
 * A drag follows the pointer through window listeners (pointer capture is a nicety), updates the
 * size live, and saves it once, when the pointer is released or the drag is cancelled.
 */
export function useMusicPanelSize() {
  const [isExpanded, setIsExpanded] = useState(loadExpanded);
  const [panelWidth, setPanelWidth] = useState(() => loadPanelWidth(loadExpanded()));
  const [panelHeight, setPanelHeight] = useState(loadPanelHeight);
  const [activeResizeEdge, setActiveResizeEdge] = useState<ResizeEdge | null>(null);
  // The size as of the latest pointer move (state lags a render behind inside the listeners).
  const sizeRef = useRef({ width: panelWidth, height: panelHeight });
  sizeRef.current = { width: panelWidth, height: panelHeight };

  /** Wide enough to count as the expanded player (the button then restores the compact size). */
  const large = isExpanded || panelWidth >= PANEL_SIZE.expandedFrom;

  const applySize = (width: number, height: number, expanded: boolean) => {
    setPanelWidth(width);
    setPanelHeight(height);
    setIsExpanded(expanded);
    sizeRef.current = { width, height };
    savePanelSize(width, height);
  };

  const toggleExpand = () => {
    if (large) applySize(PANEL_SIZE.defaultWidth, PANEL_SIZE.defaultHeight, false);
    else applySize(PANEL_SIZE.expandedWidth, PANEL_SIZE.expandedHeight, true);
  };

  const onResizeStart = (edge: ResizeEdge) => (e: ReactPointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const start = {
      x: e.clientX,
      y: e.clientY,
      width: sizeRef.current.width,
      height: sizeRef.current.height,
    };
    const grip = e.currentTarget as HTMLElement | null;
    setActiveResizeEdge(edge);
    if (grip && typeof grip.setPointerCapture === "function") {
      try {
        grip.setPointerCapture(e.pointerId);
      } catch {
        // Capture is a nicety: the drag still works through the window listeners.
      }
    }

    const handleMove = (ev: PointerEvent) => {
      ev.preventDefault();
      const next = resizedPanel(
        edge,
        start,
        { x: ev.clientX, y: ev.clientY },
        { width: window.innerWidth, height: window.innerHeight }
      );
      if (edge !== "top") {
        setPanelWidth(next.width);
        setIsExpanded(next.width >= PANEL_SIZE.expandedFrom);
      }
      if (edge !== "left") setPanelHeight(next.height);
      sizeRef.current = next;
    };
    const handleUp = (ev: PointerEvent) => {
      setActiveResizeEdge(null);
      if (grip && typeof grip.releasePointerCapture === "function") {
        try {
          grip.releasePointerCapture(ev.pointerId);
        } catch {
          // Nothing is held (already released, or never captured): nothing to undo.
        }
      }
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
      savePanelSize(sizeRef.current.width, sizeRef.current.height);
    };
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
  };

  return {
    panelWidth,
    panelHeight,
    isExpanded,
    large,
    activeResizeEdge,
    onResizeStart,
    toggleExpand,
  };
}
