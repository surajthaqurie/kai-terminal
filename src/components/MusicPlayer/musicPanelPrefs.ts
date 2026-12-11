/**
 * The music player's remembered look and placement: pinned, volume, dim level, and the panel's
 * size. Every key, default and limit in one place (they were spread through MusicPanel, each
 * read or write with its own copy of the storage try/catch). Storage that is unavailable (private
 * mode, blocked, full) is never an error: the default is used and the change is simply not
 * remembered. The keys are unchanged, so saved preferences carry over.
 */

export const MUSIC_PREF_KEYS = {
  pinned: "kai_music_pinned",
  volume: "kai_music_volume",
  dimmed: "kai_music_dimmed",
  dimPercent: "kai_music_dim_percent",
  expanded: "kai_music_expanded",
  width: "kai_music_panel_width",
  height: "kai_music_panel_height",
} as const;

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable or full: the setting just is not remembered.
  }
}

// ---- Pinned (the player stays open on Escape and outside clicks) ---------------------------
export const loadPinned = (): boolean => read(MUSIC_PREF_KEYS.pinned) === "true";
export const savePinned = (pinned: boolean): void => write(MUSIC_PREF_KEYS.pinned, String(pinned));

// ---- Volume ----------------------------------------------------------------------------------
export const DEFAULT_VOLUME = 75;
export function loadVolume(): number {
  const saved = read(MUSIC_PREF_KEYS.volume);
  if (saved !== null) return Math.max(0, Math.min(100, parseInt(saved, 10)));
  return DEFAULT_VOLUME;
}
export const saveVolume = (volume: number): void => write(MUSIC_PREF_KEYS.volume, String(volume));

// ---- Dim (the panel fades so the terminal shows through) -----------------------------------
export const DIM_MIN_PERCENT = 15;
export const DIM_MAX_PERCENT = 100;
export const DEFAULT_DIM_PERCENT = 40;
export const loadDimmed = (): boolean => read(MUSIC_PREF_KEYS.dimmed) === "true";
export const saveDimmed = (dimmed: boolean): void => write(MUSIC_PREF_KEYS.dimmed, String(dimmed));
export function clampDimPercent(percent: number): number {
  return Math.max(DIM_MIN_PERCENT, Math.min(DIM_MAX_PERCENT, percent));
}
export function loadDimPercent(): number {
  const saved = read(MUSIC_PREF_KEYS.dimPercent);
  if (saved) {
    const parsed = parseInt(saved, 10);
    if (Number.isFinite(parsed) && parsed >= DIM_MIN_PERCENT && parsed <= DIM_MAX_PERCENT) {
      return parsed;
    }
  }
  return DEFAULT_DIM_PERCENT;
}
export const saveDimPercent = (percent: number): void =>
  write(MUSIC_PREF_KEYS.dimPercent, String(percent));

// ---- Panel size ------------------------------------------------------------------------------
export const PANEL_SIZE = {
  defaultWidth: 360,
  defaultHeight: 540,
  expandedWidth: 520,
  expandedHeight: 680,
  minWidth: 300,
  /** Tall enough for the wrapped controls row (transport, then volume) at the minimum width. */
  minHeight: 360,
  /** The smallest height earlier versions let you save; a saved one below `minHeight` is raised. */
  legacyMinHeight: 320,
  /** From this width on the panel counts (and is remembered) as expanded. */
  expandedFrom: 460,
  maxWidth: 840,
  maxHeight: 960,
  /** Kept clear of the window's right edge / of the status bar and title bar. */
  viewportMarginX: 20,
  viewportMarginY: 46,
} as const;

export const loadExpanded = (): boolean => read(MUSIC_PREF_KEYS.expanded) === "true";

export function loadPanelWidth(expanded: boolean): number {
  const saved = read(MUSIC_PREF_KEYS.width);
  if (saved) {
    const parsed = parseInt(saved, 10);
    if (Number.isFinite(parsed) && parsed >= PANEL_SIZE.minWidth) return parsed;
  }
  return expanded ? PANEL_SIZE.expandedWidth : PANEL_SIZE.defaultWidth;
}

export function loadPanelHeight(): number {
  const saved = read(MUSIC_PREF_KEYS.height);
  if (saved) {
    const parsed = parseInt(saved, 10);
    if (Number.isFinite(parsed) && parsed >= PANEL_SIZE.legacyMinHeight) {
      return Math.max(PANEL_SIZE.minHeight, parsed);
    }
  }
  return PANEL_SIZE.defaultHeight;
}

/** Remembers the panel's size, and whether that size counts as expanded. */
export function savePanelSize(width: number, height: number): void {
  write(MUSIC_PREF_KEYS.width, String(width));
  write(MUSIC_PREF_KEYS.height, String(height));
  write(MUSIC_PREF_KEYS.expanded, String(width >= PANEL_SIZE.expandedFrom));
}

export type ResizeEdge = "left" | "top" | "corner";

/**
 * The panel's size while one of its grips is dragged. It is docked at the right and bottom, so
 * dragging the left edge left (or the top edge up) grows it. Clamped to the minimum and to what
 * fits the window; an edge the grip does not move keeps its size.
 */
export function resizedPanel(
  edge: ResizeEdge,
  start: { x: number; y: number; width: number; height: number },
  pointer: { x: number; y: number },
  viewport: { width: number; height: number }
): { width: number; height: number } {
  let { width, height } = start;
  if (edge === "left" || edge === "corner") {
    const maxW = Math.min(PANEL_SIZE.maxWidth, viewport.width - PANEL_SIZE.viewportMarginX);
    width = Math.max(PANEL_SIZE.minWidth, Math.min(maxW, start.width + (start.x - pointer.x)));
  }
  if (edge === "top" || edge === "corner") {
    const maxH = Math.min(PANEL_SIZE.maxHeight, viewport.height - PANEL_SIZE.viewportMarginY);
    height = Math.max(PANEL_SIZE.minHeight, Math.min(maxH, start.height + (start.y - pointer.y)));
  }
  return { width, height };
}
