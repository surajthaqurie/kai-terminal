/**
 * Webview reload keeps the terminals (REL2-04).
 *
 * A reload (F5, the webview recovering from a crash, a dev-server reload) replaces the page
 * but not the backend: every shell keeps running. The backend notices the reload, keeps the
 * window's sessions and holds their output (`PtyManager::detach_for_reload`). This module is
 * the page's half:
 *
 *  - on `pagehide`, the old page writes its tabs, their layout and a snapshot of each
 *    terminal's screen to `sessionStorage`, which a reload of the same webview keeps
 *    (`saveReloadSeed`);
 *  - the new page, before it renders, takes the sessions the backend kept for it (exactly
 *    once) and the saved tabs, and rebuilds the tabs around those sessions
 *    (`takeReattachSeed`). Each pane then attaches to its session the way a tab moved from
 *    another window does: screen snapshot first, then what the shell printed meanwhile, then
 *    live output. No shell is started twice and none is stopped.
 *
 * Sessions the saved tabs do not account for (no snapshot could be saved, e.g. after a
 * renderer crash) are never dropped: each opens in a "Recovered" tab.
 *
 * A pane whose shell was still starting when the page went away (the backend had created it,
 * the pane did not have its id yet) is found by the spawn token it gave `create_pty`, which the
 * backend keeps with the session (P3-N1). It used to come back as an extra "Recovered" tab,
 * next to the original pane starting a second shell.
 */
import type { PaneSeed, TabSeed } from "./terminalWindows";
import { buildTabSeed, type PaneCapture } from "./tabHandoff";
import { newTabId } from "./tabFactory";
import { isTauriAvailable } from "./ptyService";
import type { TerminalTab } from "../types/terminal";

/** A session the backend kept when this window's page reloaded (`DetachedSession` in pty.rs). */
export interface DetachedSession {
  id: string;
  shell_path: string;
  cwd: string;
  cols: number;
  rows: number;
  /** The token the page gave when it asked for this shell, if any (P3-N1). */
  spawn_token?: string | null;
}

/** What the reloaded page starts with: its previous tabs, attached to the running shells. */
export interface WindowReattachSeed {
  reattach: { tabs: TabSeed[]; activeIndex: number };
}

export function isReattachSeed(seed: unknown): seed is WindowReattachSeed {
  if (typeof seed !== "object" || seed === null) return false;
  const r = (seed as { reattach?: unknown }).reattach;
  return typeof r === "object" && r !== null && Array.isArray((r as { tabs?: unknown }).tabs);
}

/** What the old page saves on its way out. */
export interface SavedReload {
  version: 1;
  tabs: TabSeed[];
  activeIndex: number;
}

export const RELOAD_SEED_KEY = "kai-reload-seed";

/**
 * Characters of screen snapshot saved across all panes. `sessionStorage` holds a few MB per
 * page; a pane whose screen is larger keeps its newest rows (`boundedSnapshot`).
 */
export const RELOAD_SNAPSHOT_BUDGET_CHARS = 3 * 1024 * 1024;
/** No pane gets less than this, however many there are. */
export const MIN_PANE_SNAPSHOT_CHARS = 32 * 1024;

/** Snapshot size each of `panes` live panes may use. */
export function perPaneSnapshotBudget(panes: number): number {
  return Math.max(
    MIN_PANE_SNAPSHOT_CHARS,
    Math.floor(RELOAD_SNAPSHOT_BUDGET_CHARS / Math.max(1, panes))
  );
}

/** A terminal as the reload needs it: a synchronous capture (pagehide cannot wait). */
export interface ReloadCapturable {
  reloadCapture(maxChars: number): PaneCapture | null;
  /** The token of a shell this terminal asked for and has no id of yet, else null. */
  reloadSpawnToken?(): string | null;
}

/**
 * The tabs to save: every pane that has a running shell carries its session id and screen.
 * A pane still attaching to a shell (a moved tab, a previous reload) carries the adoption it
 * was given, so the shell is not lost if the page reloads again before it finished.
 */
/** A terminal's capture; a terminal that fails to capture just loses its screen. */
function captureOf(
  terminal: ReloadCapturable | null | undefined,
  maxChars: number
): PaneCapture | null {
  try {
    return terminal?.reloadCapture(maxChars) ?? null;
  } catch {
    return null;
  }
}

/** The spawn token of a terminal whose shell is still starting; null when it has none. */
function spawnTokenOf(terminal: ReloadCapturable | null | undefined): string | null {
  try {
    return terminal?.reloadSpawnToken?.() ?? null;
  } catch {
    return null;
  }
}

export function buildReloadSeed(
  tabs: TerminalTab[],
  activeTabId: string | undefined,
  terminals: Record<string, ReloadCapturable | null | undefined>
): SavedReload {
  const livePanes = tabs.reduce((n, t) => n + t.panes.length, 0);
  const budget = perPaneSnapshotBudget(livePanes);
  const seeds = tabs.map((tab) => {
    const captures = new Map<string, PaneCapture>();
    const tokens = new Map<string, string>();
    for (const pane of tab.panes) {
      let capture = captureOf(terminals[pane.id], budget);
      if (!capture && pane.adopt) capture = { ...pane.adopt };
      if (capture) captures.set(pane.id, capture);
      else {
        const token = spawnTokenOf(terminals[pane.id]);
        if (token) tokens.set(pane.id, token);
      }
    }
    const seed = buildTabSeed(tab, captures);
    if (tokens.size === 0) return seed;
    return {
      ...seed,
      panes: seed.panes.map((p) => {
        const spawnToken = tokens.get(p.id);
        return spawnToken ? { ...p, spawnToken } : p;
      }),
    };
  });
  const index = tabs.findIndex((t) => t.id === activeTabId);
  return { version: 1, tabs: seeds, activeIndex: index >= 0 ? index : 0 };
}

function storage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

const withoutSnapshots = (seed: SavedReload): SavedReload => ({
  ...seed,
  tabs: seed.tabs.map((t) => ({
    ...t,
    panes: t.panes.map((p) => (p.adopt ? { ...p, adopt: { ...p.adopt, snapshot: "" } } : p)),
  })),
});

/**
 * Saves `seed` for the reloaded page. When the snapshots do not fit, the tabs are saved
 * without them (the shells are still reattached; only their earlier screen is not redrawn).
 */
export function saveReloadSeed(seed: SavedReload, store: Storage | null = storage()): boolean {
  if (!store) return false;
  for (const candidate of [seed, withoutSnapshots(seed)]) {
    try {
      store.setItem(RELOAD_SEED_KEY, JSON.stringify(candidate));
      return true;
    } catch {
      // Over quota: try again smaller.
    }
  }
  try {
    store.removeItem(RELOAD_SEED_KEY);
  } catch {
    // nothing to do
  }
  return false;
}

function validPane(p: unknown): p is PaneSeed {
  if (typeof p !== "object" || p === null) return false;
  const pane = p as PaneSeed;
  if (typeof pane.id !== "string") return false;
  if (pane.spawnToken !== undefined && typeof pane.spawnToken !== "string") return false;
  const a = pane.adopt;
  return (
    a === undefined ||
    (typeof a === "object" &&
      a !== null &&
      typeof a.ptyId === "string" &&
      typeof a.snapshot === "string" &&
      Number.isFinite(a.cols) &&
      Number.isFinite(a.rows))
  );
}

function validTab(t: unknown): t is TabSeed {
  if (typeof t !== "object" || t === null) return false;
  const tab = t as TabSeed;
  return (
    typeof tab.title === "string" &&
    Array.isArray(tab.panes) &&
    tab.panes.length > 0 &&
    tab.panes.every(validPane)
  );
}

/** The saved tabs, read and removed (a later reload never sees a stale copy). */
export function takeReloadSeed(store: Storage | null = storage()): SavedReload | null {
  if (!store) return null;
  let raw: string | null;
  try {
    raw = store.getItem(RELOAD_SEED_KEY);
    store.removeItem(RELOAD_SEED_KEY);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SavedReload>;
    if (parsed?.version !== 1 || !Array.isArray(parsed.tabs)) return null;
    const tabs = parsed.tabs.filter(validTab);
    const activeIndex = Number.isInteger(parsed.activeIndex) ? (parsed.activeIndex as number) : 0;
    return { version: 1, tabs, activeIndex };
  } catch {
    return null;
  }
}

/**
 * The tabs the reloaded page starts with, or null for an ordinary start (the backend kept
 * no session for it). Every kept session ends up in exactly one pane: the pane that showed
 * it, else a "Recovered" tab of its own. A pane whose session is gone starts a new shell
 * (hidden tabs only when first shown).
 */
export function buildReattachSeed(
  saved: SavedReload | null,
  detached: readonly DetachedSession[]
): WindowReattachSeed | null {
  if (detached.length === 0) return null;
  const live = new Map(detached.map((d) => [d.id, d]));
  const byToken = new Map(
    detached.flatMap((d) => (d.spawn_token ? [[d.spawn_token, d] as const] : []))
  );
  const used = new Set<string>();
  const tabs: TabSeed[] = (saved?.tabs ?? []).map((tab) => ({
    ...tab,
    panes: tab.panes.map(({ spawnToken, ...pane }) => {
      const id = pane.adopt?.ptyId;
      if (id && live.has(id) && !used.has(id)) {
        used.add(id);
        return pane;
      }
      // Still starting when the page went away: its shell is the one started with its token.
      const started = spawnToken ? byToken.get(spawnToken) : undefined;
      if (started && !used.has(started.id)) {
        used.add(started.id);
        return {
          ...pane,
          adopt: { ptyId: started.id, snapshot: "", cols: started.cols, rows: started.rows },
        };
      }
      return { ...pane, adopt: undefined };
    }),
  }));
  let recovered = 0;
  for (const d of detached) {
    if (used.has(d.id)) continue;
    used.add(d.id);
    recovered += 1;
    const paneId = `${newTabId()}-p1`;
    tabs.push({
      title: recovered === 1 ? "Recovered" : `Recovered ${recovered}`,
      shellPath: d.shell_path || undefined,
      cwd: d.cwd || undefined,
      splitDirection: "none",
      activePaneId: paneId,
      panes: [
        {
          id: paneId,
          shellPath: d.shell_path || undefined,
          cwd: d.cwd || undefined,
          adopt: { ptyId: d.id, snapshot: "", cols: d.cols, rows: d.rows },
        },
      ],
    });
  }
  const savedIndex = saved?.activeIndex ?? 0;
  const activeIndex = savedIndex >= 0 && savedIndex < tabs.length ? savedIndex : 0;
  return { reattach: { tabs, activeIndex } };
}

/** The sessions the backend kept for this window's previous page (handed over once). */
export async function takeDetachedSessions(): Promise<DetachedSession[]> {
  if (!isTauriAvailable()) return [];
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const list = await invoke<DetachedSession[]>("pty_reattach_take");
    return Array.isArray(list) ? list : [];
  } catch (err) {
    console.warn("Could not reattach the terminals of the previous page:", err);
    return [];
  }
}

/**
 * What a terminal window starts with after a reload, or null. Called once, before the app
 * renders; the saved tabs are consumed either way.
 */
export async function takeReattachSeed(
  take: () => Promise<DetachedSession[]> = takeDetachedSessions,
  store: Storage | null = storage()
): Promise<WindowReattachSeed | null> {
  const saved = takeReloadSeed(store);
  const detached = await take();
  return buildReattachSeed(saved, detached);
}
