import { useEffect } from "react";
import { watchAppQuitRequests, watchWindowCloseRequests } from "../services/appWindow";
import { createListenerGroup } from "../services/listenerGroup";
import { useLatest } from "./useLatest";

/**
 * The operating system asking to close this window (Alt+F4, the taskbar) or to quit Kai as a
 * whole (macOS Cmd+Q, the app menu's Quit) goes through the same running-work question as the
 * close button (`useCloseGuard`, REL2-03): the backend waits for the page's acknowledgement
 * (`appWindow.ts`) and the guard decides. Subscribed once for the window's lifetime; the latest
 * handlers are always called.
 */
export function useSystemCloseRequests({
  requestCloseWindow,
  requestQuitApp,
}: {
  requestCloseWindow: () => void;
  requestQuitApp: () => void;
}): void {
  const closeWindowRef = useLatest(requestCloseWindow);
  const quitAppRef = useLatest(requestQuitApp);
  useEffect(() => {
    const listeners = createListenerGroup();
    void listeners.add(watchWindowCloseRequests(() => closeWindowRef.current()));
    void listeners.add(watchAppQuitRequests(() => quitAppRef.current()));
    return listeners.dispose;
  }, [closeWindowRef, quitAppRef]);
}
