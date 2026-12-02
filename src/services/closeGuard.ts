import { PtyService } from "./ptyService";

/** What a close would end; decides the wording of the confirmation. */
export type CloseKind = "tab" | "pane" | "window" | "workspace";

export interface CloseConfirmation {
  title: string;
  message: string;
  confirmLabel: string;
}

/**
 * Which of `paneIds` have a command running right now, in the order given.
 *
 * `backendIdOf` maps a pane to its live shell session (null while it has none,
 * e.g. a restored tab that was never shown). Any failure counts as "none busy":
 * checking must never be able to stop the user from closing something.
 */
export async function findBusyPanes(
  paneIds: readonly string[],
  backendIdOf: (paneId: string) => string | null | undefined,
  busySessions: (ids: string[]) => Promise<string[]> = (ids) => PtyService.busySessions(ids)
): Promise<string[]> {
  const ids = liveSessionIds(paneIds, backendIdOf);
  if (ids.length === 0) return [];
  let busy: Set<string>;
  try {
    busy = new Set(await busySessions(ids));
  } catch {
    return [];
  }
  // Several panes can't share a session, but a pane is reported once per session anyway.
  const seen = new Set<string>();
  return paneIds.filter((paneId) => {
    const id = backendIdOf(paneId);
    if (!id || !busy.has(id) || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

/** How many of `paneIds` have a command running right now (see {@link findBusyPanes}). */
export async function countBusyPanes(
  paneIds: readonly string[],
  backendIdOf: (paneId: string) => string | null | undefined,
  busySessions?: (ids: string[]) => Promise<string[]>
): Promise<number> {
  return (await findBusyPanes(paneIds, backendIdOf, busySessions)).length;
}

/** A tab that has running commands a close would end, for the confirmation's list. */
export interface BusyTab {
  id: string;
  title: string;
  color?: string;
  /** Running commands in this tab (one per busy pane). */
  running: number;
}

/** The tabs behind `busyPaneIds`, in tab order, with how many commands each runs. */
export function busyTabsOf(
  tabs: readonly { id: string; title: string; color?: string; panes: readonly { id: string }[] }[],
  busyPaneIds: readonly string[]
): BusyTab[] {
  const busy = new Set(busyPaneIds);
  const out: BusyTab[] = [];
  for (const tab of tabs) {
    const running = tab.panes.filter((p) => busy.has(p.id)).length;
    if (running > 0) out.push({ id: tab.id, title: tab.title, color: tab.color, running });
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

/** Confirmation text for closing `kind` while `busy` panes still run a command. */
export function describeClose(kind: CloseKind, busy: number): CloseConfirmation {
  const what =
    busy === 1 ? "a command that is still running" : `${busy} commands that are still running`;
  switch (kind) {
    case "pane":
      return {
        title: "Close this pane?",
        message: `This pane has ${what}. Closing it ends the command.`,
        confirmLabel: "Close pane",
      };
    case "tab":
      return {
        title: "Close this tab?",
        message: `This tab has ${what}. Closing it ends ${busy === 1 ? "it" : "them"}.`,
        confirmLabel: "Close tab",
      };
    case "window":
      return {
        title: "Close this window?",
        message: `This is the last tab and it has ${what}. Closing it ends ${
          busy === 1 ? "it" : "them"
        } and closes the window.`,
        confirmLabel: "Close window",
      };
    case "workspace":
      return {
        title: "Replace the open tabs?",
        message: `Loading this workspace closes every open tab, and ${what} will be ended.`,
        confirmLabel: "Load workspace",
      };
  }
}
