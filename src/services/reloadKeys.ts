// Kept free of imports: it is loaded with the page's entry chunk (main.tsx), before the app.

/**
 * Browser reload keys (F5, Ctrl/Cmd+R, with Shift or Ctrl): in a release build they are
 * swallowed unless something on the page (the terminal, an app shortcut) already handled
 * them. A reload no longer stops anything, but it still flickers, closes dialogs and loses
 * unsaved UI state, so it should never happen by accident.
 */
export function isReloadShortcut(e: KeyboardEvent, mac: boolean): boolean {
  if (e.key === "F5") return true;
  const primary = mac ? e.metaKey : e.ctrlKey;
  return primary && !e.altKey && (e.key === "r" || e.key === "R" || e.code === "KeyR");
}

/** Installs the reload-key guard (see `isReloadShortcut`). Returns its remover. */
export function guardReloadShortcuts(target: Window, mac: boolean): () => void {
  const onKeyDown = (e: KeyboardEvent) => {
    if (!e.defaultPrevented && isReloadShortcut(e, mac)) e.preventDefault();
  };
  target.addEventListener("keydown", onKeyDown);
  return () => target.removeEventListener("keydown", onKeyDown);
}
