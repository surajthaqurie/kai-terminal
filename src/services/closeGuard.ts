import { ALL_SESSIONS, describeWork, type WorkReport } from "./runningWork";

/** What an operation would end; decides the wording of the confirmation. */
export type CloseKind = "tab" | "pane" | "window" | "workspace" | "update" | "quit";

export interface CloseConfirmation {
  title: string;
  message: string;
  confirmLabel: string;
}

/** The panes behind a {@link WorkReport}, in the order given. */
export interface PanesAtRisk {
  /** Panes with a command running. */
  running: string[];
  /** Panes whose state Kai could not determine (protected like running ones). */
  unknown: string[];
}

/**
 * Which of `paneIds` the report puts at risk. `backendIdOf` maps a pane to its live shell
 * session (null while it has none, e.g. a restored tab that was never shown: nothing can be
 * running there). A pane is reported once per session.
 */
export function panesAtRisk(
  paneIds: readonly string[],
  backendIdOf: (paneId: string) => string | null | undefined,
  report: WorkReport
): PanesAtRisk {
  const running = new Set(report.running);
  const unknown = new Set(report.unknown);
  const everything = unknown.has(ALL_SESSIONS);
  const seen = new Set<string>();
  const out: PanesAtRisk = { running: [], unknown: [] };
  for (const paneId of paneIds) {
    const id = backendIdOf(paneId);
    if (!id || seen.has(id)) continue;
    if (running.has(id)) out.running.push(paneId);
    else if (everything || unknown.has(id)) out.unknown.push(paneId);
    else continue;
    seen.add(id);
  }
  return out;
}

/** A tab with work a close would end, for the confirmation's list. */
export interface BusyTab {
  id: string;
  title: string;
  color?: string;
  /** Running commands in this tab (one per busy pane). */
  running: number;
  /** Terminals in this tab Kai could not check (present only when there are some). */
  unknown?: number;
}

/**
 * The tabs behind `busyPaneIds` (and `unknownPaneIds`), in tab order, with how many commands
 * each runs and how many of its terminals could not be checked.
 */
export function busyTabsOf(
  tabs: readonly { id: string; title: string; color?: string; panes: readonly { id: string }[] }[],
  busyPaneIds: readonly string[],
  unknownPaneIds: readonly string[] = []
): BusyTab[] {
  const busy = new Set(busyPaneIds);
  const unsure = new Set(unknownPaneIds);
  const out: BusyTab[] = [];
  for (const tab of tabs) {
    const running = tab.panes.filter((p) => busy.has(p.id)).length;
    const unknown = tab.panes.filter((p) => unsure.has(p.id)).length;
    if (running === 0 && unknown === 0) continue;
    const row: BusyTab = { id: tab.id, title: tab.title, color: tab.color, running };
    if (unknown > 0) row.unknown = unknown;
    out.push(row);
  }
  return out;
}

/** Live shell session ids behind `paneIds` (no nulls, no duplicates). */
export function liveSessionIds(
  paneIds: readonly string[],
  backendIdOf: (paneId: string) => string | null | undefined
): string[] {
  const ids = new Set<string>();
  for (const paneId of paneIds) {
    const id = backendIdOf(paneId);
    if (id) ids.add(id);
  }
  return [...ids];
}

/**
 * Confirmation text for `kind` while `running` panes run a command and `unknown` panes could
 * not be checked. `elsewhere` counts the work in other windows (an update or a quit ends it too).
 */
export function describeClose(
  kind: CloseKind,
  running: number,
  unknown = 0,
  elsewhere = 0
): CloseConfirmation {
  const what = describeWork(running, unknown);
  const them = running + unknown === 1 ? "it" : "them";
  const others =
    elsewhere > 0
      ? ` (${elsewhere} in ${elsewhere === 1 ? "another window" : "other windows"})`
      : "";
  switch (kind) {
    case "pane":
      return {
        title: "Close this pane?",
        message: `This pane has ${what}. Closing it ends ${
          unknown === 0 ? "the command" : "anything running there"
        }.`,
        confirmLabel: "Close pane",
      };
    case "tab":
      return {
        title: "Close this tab?",
        message: `This tab has ${what}. Closing it ends ${them}.`,
        confirmLabel: "Close tab",
      };
    case "window":
      return {
        title: "Close this window?",
        message: `This is the last tab and it has ${what}. Closing it ends ${them} and closes the window.`,
        confirmLabel: "Close window",
      };
    case "workspace":
      return {
        title: "Replace the open tabs?",
        message: `Loading this workspace closes every open tab, and ${what} will be ended.`,
        confirmLabel: "Load workspace",
      };
    case "update":
      return {
        title: "Install the update now?",
        message: `Kai quits to install the update and reopens by itself. That ends ${what}${others}. Cancel to keep working; the update stays ready to install.`,
        confirmLabel: "Install and restart",
      };
    case "quit":
      return {
        title: "Quit Kai?",
        message: `Quitting closes every window and ends ${what}${others}.`,
        confirmLabel: "Quit Kai",
      };
  }
}
