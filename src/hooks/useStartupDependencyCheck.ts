import { useEffect } from "react";
import { checkDependencies, shouldRemindAtStartup } from "../services/dependencyService";
import { useLatest } from "./useLatest";

/** Delay after start-up before the check runs, so it never competes with the first shell. */
export const DEPENDENCY_CHECK_DELAY_MS = 4000;

/**
 * First launches on a clean machine: once, a few seconds after start-up, offer the dependency
 * setup if Git or Node.js is missing (`shouldRemindAtStartup` decides, and closing the setup keeps
 * it from coming back until something else goes missing). The main window only (`enabled`). The
 * check is a convenience: a failure is ignored, the palette command still opens the setup.
 */
export function useStartupDependencyCheck(enabled: boolean, offerSetup: () => void): void {
  const offerSetupRef = useLatest(offerSetup);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      checkDependencies(false)
        .then((report) => {
          if (!cancelled && report && shouldRemindAtStartup(report)) offerSetupRef.current();
        })
        .catch(() => {});
    }, DEPENDENCY_CHECK_DELAY_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, offerSetupRef]);
}
