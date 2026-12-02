/**
 * "The user is working": a line was submitted in a terminal. Used to withdraw the
 * previous-session offer once the user has started on something new, so the
 * work in the starter tab is saved instead of being held back for the offer.
 */
const COMMAND_SUBMITTED_EVENT = "kai-command-submitted";

/** Called with the terminal's input: signals when it submits a line (Enter / pasted lines). */
export function noteTerminalInput(data: string): void {
  // Escape sequences (arrow keys, terminal replies to queries) are not the user working.
  if (data.startsWith("\x1b") || !/[\r\n]/.test(data)) return;
  window.dispatchEvent(new CustomEvent(COMMAND_SUBMITTED_EVENT));
}

/** Runs `cb` whenever a line is submitted in any terminal of this window. Returns the unsubscribe. */
export function onCommandSubmitted(cb: () => void): () => void {
  window.addEventListener(COMMAND_SUBMITTED_EVENT, cb);
  return () => window.removeEventListener(COMMAND_SUBMITTED_EVENT, cb);
}
