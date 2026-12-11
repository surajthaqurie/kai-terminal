import { useCallback, useRef, useState, type RefObject } from "react";
import { closeAppWindow, quitApp } from "../services/appWindow";
import {
  busyTabsOf,
  describeClose,
  liveSessionIds,
  panesAtRisk,
  type BusyTab,
  type CloseConfirmation,
  type CloseKind,
} from "../services/closeGuard";
import { PtyService } from "../services/ptyService";
import { ALL_SESSIONS, checkWork, runProtected, type WorkReport } from "../services/runningWork";
import type { HandoffTerminal } from "../services/tabHandoff";
import type { TerminalTab } from "../types/terminal";
import type { Workspace } from "../services/workspaces";

export interface PendingClose extends CloseConfirmation {
  kind: CloseKind;
  /** The tabs (of this window) whose work the operation would end, in tab order. */
  stopping: BusyTab[];
  confirm: () => void;
  cancel: () => void;
}

/** What became of a protected operation (see `services/runningWork.ts`). */
export type ProtectedResult<T> =
  | { outcome: "done"; value: T }
  /** The user said no, or work kept starting: nothing was touched. */
  | { outcome: "cancelled" }
  /** Another question was already open: this request was dropped, nothing was touched. */
  | { outcome: "busy" };

interface CloseGuardOptions {
  tabsRef: RefObject<TerminalTab[]>;
  activeTabIdRef: RefObject<string>;
  terminalRefs: RefObject<Record<string, HandoffTerminal | null | undefined>>;
  closeTab: (id: string) => void;
  closeActivePane: () => void;
  restoreWorkspace: (workspace: Workspace) => void;
}

/** Every session in every window (an update or a quit ends them all). */
const checkAllWork = () => checkWork((ids) => PtyService.workReport(ids));

/**
 * Running-work protection for everything the user does that would end terminal sessions:
 * closing a tab, a pane or the window, loading a workspace, installing an update, quitting.
 * All of them follow one policy (`runProtected`) and share one question, so there is one
 * dialog at a time and a second request while it is open is dropped.
 *
 * A shell that exits by itself still closes its pane directly, never through here. When no
 * pane has a live shell the close happens immediately and synchronously, exactly as before;
 * otherwise the backend is asked what the sessions are doing, and only work that is running
 * or could not be checked leads to a question.
 */
export function useCloseGuard({
  tabsRef,
  activeTabIdRef,
  terminalRefs,
  closeTab,
  closeActivePane,
  restoreWorkspace,
}: CloseGuardOptions) {
  const [pending, setPending] = useState<PendingClose | null>(null);
  // A check or an open question is in progress: further requests are dropped until it ends.
  const busy = useRef(false);

  const backendIdOf = useCallback(
    (paneId: string) => terminalRefs.current[paneId]?.handoffSessionId() ?? null,
    [terminalRefs]
  );

  const allPaneIds = useCallback(
    () => tabsRef.current.flatMap((t) => t.panes.map((p) => p.id)),
    [tabsRef]
  );

  /** Puts the question about `report` to the user; resolves true for "go ahead". */
  const ask = useCallback(
    (kind: CloseKind, paneIds: readonly string[], report: WorkReport) =>
      new Promise<boolean>((resolve) => {
        const panes = panesAtRisk(paneIds, backendIdOf, report);
        const here = new Set([...panes.running, ...panes.unknown].map(backendIdOf));
        const everything = report.unknown.includes(ALL_SESSIONS);
        const running = report.running.length;
        const unknown = everything ? Math.max(1, panes.unknown.length) : report.unknown.length;
        const elsewhere = [...report.running, ...report.unknown].filter(
          (id) => id !== ALL_SESSIONS && !here.has(id)
        ).length;
        const settle = (answer: boolean) => {
          setPending(null);
          resolve(answer);
        };
        setPending({
          ...describeClose(kind, running, unknown, elsewhere),
          kind,
          stopping: busyTabsOf(tabsRef.current, panes.running, panes.unknown),
          confirm: () => settle(true),
          cancel: () => settle(false),
        });
      }),
    [backendIdOf, tabsRef]
  );

  /** Runs `proceed` under the running-work policy, one question at a time. */
  const protect = useCallback(
    async <T>(
      kind: CloseKind,
      paneIds: readonly string[],
      check: () => Promise<WorkReport>,
      proceed: (acknowledged: string[]) => Promise<T>
    ): Promise<ProtectedResult<T>> => {
      if (busy.current) return { outcome: "busy" };
      busy.current = true;
      try {
        return await runProtected({ check, ask: (r) => ask(kind, paneIds, r), proceed });
      } finally {
        busy.current = false;
      }
    },
    [ask]
  );

  /**
   * Closing the window (its last tab, its close button, the system asking). The backend checks
   * again when it closes (R4: closing the last window quits Kai and ends every session, also
   * ones no pane shows): it gets the sessions the user agreed to end, and refuses when more is
   * at risk by then, which asks again. So this always goes through the policy, even with no
   * live pane here. In a browser (no window to close) `fallback` runs instead.
   */
  const closeWindowProtected = useCallback(
    (paneIds: string[], fallback: () => void) => {
      void protect(
        "window",
        paneIds,
        () => checkWork((ids) => PtyService.workReport(ids), liveSessionIds(paneIds, backendIdOf)),
        async (acknowledged) => {
          if (!(await closeAppWindow(acknowledged))) fallback();
        }
      ).catch((err: unknown) => console.warn("Close failed:", err));
    },
    [backendIdOf, protect]
  );

  const guard = useCallback(
    (paneIds: string[], kind: CloseKind, proceed: () => void) => {
      if (busy.current) return;
      if (liveSessionIds(paneIds, backendIdOf).length === 0) {
        proceed();
        return;
      }
      // The live sessions are listed again on every check: a shell that starts while the
      // question is open is part of the next one.
      void protect(
        kind,
        paneIds,
        () => checkWork((ids) => PtyService.workReport(ids), liveSessionIds(paneIds, backendIdOf)),
        async () => proceed()
      ).catch((err: unknown) => console.warn("Close failed:", err));
    },
    [backendIdOf, protect]
  );

  const requestCloseTab = useCallback(
    (id: string) => {
      const tab = tabsRef.current.find((t) => t.id === id);
      if (!tab) return;
      const paneIds = tab.panes.map((p) => p.id);
      if (tabsRef.current.length <= 1) {
        // The last tab: closing it closes the window.
        closeWindowProtected(paneIds, () => closeTab(id));
        return;
      }
      guard(paneIds, "tab", () => closeTab(id));
    },
    [tabsRef, guard, closeTab, closeWindowProtected]
  );

  const requestCloseActivePane = useCallback(() => {
    const tab = tabsRef.current.find((t) => t.id === activeTabIdRef.current);
    // A single-pane tab has nothing to close here (the tab itself is closed instead).
    if (!tab || tab.panes.length <= 1) {
      closeActivePane();
      return;
    }
    guard(tab.activePaneId ? [tab.activePaneId] : [], "pane", closeActivePane);
  }, [tabsRef, activeTabIdRef, guard, closeActivePane]);

  const requestRestoreWorkspace = useCallback(
    (workspace: Workspace) => {
      guard(allPaneIds(), "workspace", () => restoreWorkspace(workspace));
    },
    [allPaneIds, guard, restoreWorkspace]
  );

  /** Closing the whole window (its close button, or the system asking): every shell in it ends. */
  const requestCloseWindow = useCallback(() => {
    closeWindowProtected(allPaneIds(), () => {});
  }, [allPaneIds, closeWindowProtected]);

  /**
   * Installing an update (REL2-02): Kai quits so the installer can replace it, which ends every
   * session in every window. `launch` gets the sessions the user agreed to end; the backend
   * refuses it when more is at risk by then, and the user is asked again.
   */
  const protectUpdate = useCallback(
    <T>(launch: (acknowledged: string[]) => Promise<T>) =>
      protect("update", allPaneIds(), checkAllWork, launch),
    [protect, allPaneIds]
  );

  /** Quitting Kai (REL2-03; macOS Cmd+Q): every window closes and every session ends. */
  const requestQuitApp = useCallback(() => {
    void protect("quit", allPaneIds(), checkAllWork, (acknowledged) => quitApp(acknowledged)).catch(
      (err: unknown) => console.warn("Quit failed:", err)
    );
  }, [protect, allPaneIds]);

  return {
    pending,
    requestCloseTab,
    requestCloseActivePane,
    requestRestoreWorkspace,
    requestCloseWindow,
    protectUpdate,
    requestQuitApp,
  };
}
