import { useCallback, useEffect, useRef } from "react";
import { shouldRestoreTerminalFocus } from "./useWindowRefit";

/** Tries after the first frame, 50 ms apart, before a focus request gives up. */
export const FOCUS_RETRIES = 3;
export const FOCUS_RETRY_MS = 50;

/**
 * Keyboard follows the active terminal: the application policy that nothing in the app moves
 * focus into a terminal by itself, so every action that changes the active terminal hands it
 * over explicitly. Without it the TabBar's + button kept focus after opening a tab (every
 * Space/Enter typed as "a command" opened another tab), and a session exit dropped focus to the
 * document, so typed keys went nowhere.
 *
 * - `focusActiveTerminalSoon()` focuses the active terminal as soon as it exists: a new pane
 *   mounts on the next commit, so its handle may not be registered yet (bounded retry). A newer
 *   request replaces a pending one; unmount cancels it.
 * - Whatever switches the tab (Ctrl+Tab, Ctrl+1-9, the palette, closing a tab, a restored
 *   session) hands focus over, unless focus sits on a real control (tab-bar arrow keys, an open
 *   dialog's field): only an empty focus or the previous terminal's own input is taken.
 */
export function useTerminalFocus({
  activeTabId,
  getActiveTerminal,
}: {
  activeTabId: string;
  getActiveTerminal: () => { focus(): void } | null | undefined;
}): () => void {
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const cancelPending = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    rafRef.current = null;
    timerRef.current = null;
  }, []);
  // Drop a pending retry on unmount so it cannot fire after teardown.
  useEffect(() => cancelPending, [cancelPending]);

  const focusActiveTerminalSoon = useCallback(() => {
    cancelPending();
    const attempt = (tries: number) => {
      rafRef.current = null;
      timerRef.current = null;
      const term = getActiveTerminal();
      if (term) {
        term.focus();
      } else if (tries > 0) {
        timerRef.current = window.setTimeout(() => attempt(tries - 1), FOCUS_RETRY_MS);
      }
    };
    rafRef.current = requestAnimationFrame(() => attempt(FOCUS_RETRIES));
  }, [getActiveTerminal, cancelPending]);

  const lastActiveTabIdRef = useRef(activeTabId);
  useEffect(() => {
    if (lastActiveTabIdRef.current === activeTabId) return;
    lastActiveTabIdRef.current = activeTabId;
    if (shouldRestoreTerminalFocus(document.activeElement)) focusActiveTerminalSoon();
  }, [activeTabId, focusActiveTerminalSoon]);

  return focusActiveTerminalSoon;
}
