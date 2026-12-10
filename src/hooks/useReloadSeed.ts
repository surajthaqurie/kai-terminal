import { useEffect, type RefObject } from "react";
import { buildReloadSeed, saveReloadSeed, type ReloadCapturable } from "../services/reloadReattach";
import type { TerminalTab } from "../types/terminal";

interface ReloadSeedOptions {
  tabsRef: RefObject<TerminalTab[]>;
  activeTabIdRef: RefObject<string>;
  terminalRefs: RefObject<Record<string, ReloadCapturable | null>>;
}

/**
 * Saves this window's tabs, with each running shell's session id and screen, when the page
 * goes away (REL2-04). If it is a reload, the next page attaches to the same shells
 * (`takeReattachSeed` in `main.tsx`); if the window is closing, the saved copy goes with it.
 * One listener per page, removed on unmount; `pagehide` cannot wait, so the capture is
 * synchronous.
 */
export function useReloadSeed({ tabsRef, activeTabIdRef, terminalRefs }: ReloadSeedOptions) {
  useEffect(() => {
    const onPageHide = () => {
      saveReloadSeed(
        buildReloadSeed(tabsRef.current, activeTabIdRef.current, terminalRefs.current)
      );
    };
    window.addEventListener("pagehide", onPageHide);
    return () => window.removeEventListener("pagehide", onPageHide);
  }, [tabsRef, activeTabIdRef, terminalRefs]);
}
