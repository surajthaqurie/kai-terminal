import { useCallback, useRef } from "react";
import { shellLabel, shellSwitchPlan } from "../services/paneShell";
import { checkWork, workState, type WorkReport } from "../services/runningWork";
import type { ShellProfile } from "../types/terminal";

/** What the footer shell picker needs from the rest of the app. */
export interface ShellSwitchDeps {
  activeTabId: string | null | undefined;
  activePaneId: string | null | undefined;
  /** The live backend session of a pane, or null while it has none. */
  sessionOf: (paneId: string) => string | null;
  /** Asks the backend what the sessions are doing (`PtyService.workReport`). */
  queryWork: (ids?: string[]) => Promise<unknown>;
  /** Switch the pane's shell in place (it restarts in the same folder). */
  switchInPlace: (tabId: string, paneId: string, shell: ShellProfile) => void;
  /** Open the shell beside the pane instead; returns where, or null when it could not. */
  openBeside: (tabId: string, paneId: string, shell: ShellProfile) => "split" | "tab" | null;
  notify: (kind: "info", message: string) => void;
}

/** The notice shown when the chosen shell opened beside a terminal instead of replacing it. */
export function shellOpenedBesideNotice(
  shell: ShellProfile,
  report: WorkReport,
  sameSession: boolean,
  where: "split" | "tab"
): string {
  const why =
    sameSession && workState(report) === "running"
      ? "A command is still running in this terminal"
      : "Kai could not confirm this terminal is idle";
  return `${why}, so ${shellLabel(shell)} opened in a ${
    where === "split" ? "new pane beside it" : "new tab"
  }. Nothing was stopped.`;
}

/**
 * Footer shell picker (REL2-01, running-work protection): from now on, commands in the focused
 * terminal run in the chosen shell, and nothing that is running gets stopped.
 * - Idle at its prompt (or no live shell yet): the terminal switches shell in place.
 * - A command is running, Kai could not tell, or the terminal changed while it was checked: it is
 *   left alone and the chosen shell opens beside it (`shellSwitchPlan`).
 * While one switch is being checked (a single backend query), further picks are ignored, so
 * rapid clicks cannot restart a terminal twice. A failed check counts as unknown, never idle
 * (`checkWork`).
 */
export function useShellSwitch(deps: ShellSwitchDeps): (shell: ShellProfile) => void {
  const pendingRef = useRef(false);
  const { activeTabId, activePaneId, sessionOf, queryWork, switchInPlace, openBeside, notify } =
    deps;
  return useCallback(
    (shell: ShellProfile) => {
      const tabId = activeTabId;
      const paneId = activePaneId;
      if (!tabId || !paneId || pendingRef.current) return;
      const sessionId = sessionOf(paneId);
      if (!sessionId) {
        switchInPlace(tabId, paneId, shell); // nothing running there to keep
        return;
      }
      pendingRef.current = true;
      void checkWork(queryWork, [sessionId])
        .then((report) => {
          const stillSame = sessionOf(paneId) === sessionId;
          if (shellSwitchPlan(report, stillSame) === "in-place") {
            switchInPlace(tabId, paneId, shell);
            return;
          }
          const opened = openBeside(tabId, paneId, shell);
          if (!opened) return;
          notify("info", shellOpenedBesideNotice(shell, report, stillSame, opened));
        })
        .finally(() => {
          pendingRef.current = false;
        });
    },
    [activeTabId, activePaneId, sessionOf, queryWork, switchInPlace, openBeside, notify]
  );
}
