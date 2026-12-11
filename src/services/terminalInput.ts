/**
 * What a terminal pane does with typed input before it reaches the shell, apart from xterm and
 * the PTY: two small state machines that lived inline in `TerminalView` (as five refs and
 * ~90 lines of its mount effect) and could only be tested through a mounted pane.
 *
 * - {@link createGhostInputGuard}: stray mouse / focus reports and leftover terminal-query
 *   replies that a dead TUI leaves behind (the "ghost typing" of `[<35;..` into the prompt).
 * - {@link createCommandLineBuffer}: the unfinished command line, in memory only, so an Enter can
 *   be checked for "this line probably changes the directory" (see `paneCwdTracker`).
 *
 * Neither touches xterm: the pane asks the screen type, and writes the mode-reset sequence when
 * told to.
 */
import {
  AGENT_FINISHED_MARKER,
  STALE_REPLY_WINDOW_MS,
  lastQueryEnd,
  scanAgentFinishedTail,
  shouldAutoResetModes,
  stripStaleTerminalReplies,
  stripStuckInputReports,
  terminalQueries,
  terminalReplyKind,
  type TerminalQueryKind,
} from "./terminalModes";

/** Longest unfinished query carried to the next output chunk (characters). */
const QUERY_TAIL_MAX = 32;

export interface FilteredInput {
  /** What may go to the shell; empty when nothing is left. */
  forward: string;
  /** The emulator's mouse / focus / bracketed-paste modes should be reset now. */
  resetModes: boolean;
}

export interface GhostInputGuard {
  /** A fresh shell: nothing stuck, no agent seen (every PTY spawn). */
  reset(): void;
  /**
   * Input xterm is about to send. `onAlternateScreen` reads the active buffer; if reading it
   * throws (the emulator is going away) the input passes through untouched.
   */
  filterInput(data: string, onAlternateScreen: () => boolean, now?: number): FilteredInput;
  /**
   * Output on its way to the screen. Returns true when it carried Kai's "agent finished" marker:
   * the agent is gone, so its modes should be reset now and its leftover replies dropped.
   */
  observeOutput(chunk: string, now?: number): boolean;
}

/**
 * Ghost-typing protection. When a fullscreen TUI dies without restoring its DECSET modes, the
 * emulator keeps turning every mouse move / focus change into SGR / X10 / focus reports. A shell
 * prompt on the NORMAL buffer never consumes those, so they are stripped there. Fullscreen TUIs
 * run on the ALTERNATE screen, where reports pass through untouched; entering it also clears the
 * tracking, so a fresh TUI is never penalised for an old leak. The emulator-side reset is gentle
 * (`shouldAutoResetModes`): the first stray report is only dropped, unless the agent-finished
 * marker already proved the TUI is gone.
 */
export function createGhostInputGuard(): GhostInputGuard {
  /** Consecutive chunks with stripped reports, on the normal buffer. */
  let strippedCount = 0;
  /** The agent-finished marker was seen since the last reset. */
  let agentFinished = false;
  /** Epoch ms until which leftover query replies (DA / CPR / OSC colour) are dropped. */
  let staleReplyUntil = 0;
  /** Cross-chunk tail for the marker, which can straddle two output events. */
  let markerTail = "";
  /**
   * Queries printed after the marker that are still waiting for their reply, by kind (R7). The
   * agent is gone, but the shell or the next program asks too (PSReadLine asks where the cursor
   * is), and dropping that reply left it waiting.
   */
  let outstanding = new Map<TerminalQueryKind, number>();
  /** The start of a query split across two output chunks, while the window is open. */
  let queryTail = "";

  const clearQueries = () => {
    outstanding = new Map();
    queryTail = "";
  };

  const clearTracking = () => {
    strippedCount = 0;
    agentFinished = false;
    staleReplyUntil = 0;
    clearQueries();
  };

  /** Notes the queries in output printed after the marker. */
  const trackQueries = (output: string) => {
    const text = queryTail + output;
    for (const kind of terminalQueries(text)) {
      outstanding.set(kind, (outstanding.get(kind) ?? 0) + 1);
    }
    // An ESC after the last complete query may be the start of the next one.
    const esc = text.lastIndexOf("\x1b");
    queryTail =
      esc >= lastQueryEnd(text) && text.length - esc <= QUERY_TAIL_MAX ? text.slice(esc) : "";
  };

  /** A reply whose query is waiting is let through (and the query counts as answered). */
  const answersAQuery = (reply: string) => {
    const kind = terminalReplyKind(reply);
    const waiting = kind ? (outstanding.get(kind) ?? 0) : 0;
    if (!kind || waiting === 0) return false;
    outstanding.set(kind, waiting - 1);
    return true;
  };

  return {
    reset() {
      clearTracking();
      markerTail = "";
    },
    filterInput(data, onAlternateScreen, now = Date.now()) {
      let alternate: boolean;
      try {
        alternate = onAlternateScreen();
      } catch {
        return { forward: data, resetModes: false };
      }
      if (alternate) {
        clearTracking();
        return { forward: data, resetModes: false };
      }
      // Replies to terminal queries the (now exited) agent made would be typed into the shell as
      // garbage and leave a lone ESC pending: inside the short post-agent window they are dropped,
      // on their own or together with stray reports (P5-N1: they used to be dropped only when a
      // stray report came with them).
      // A reply to a query printed after the marker (by the shell, not the agent) still arrives.
      const scanned = now < staleReplyUntil ? stripStaleTerminalReplies(data, answersAQuery) : data;
      const stripped = stripStuckInputReports(scanned, false);
      let resetModes = false;
      if (stripped.length !== scanned.length) {
        strippedCount += 1;
        resetModes = shouldAutoResetModes(strippedCount, agentFinished);
      }
      return { forward: stripped, resetModes };
    },
    observeOutput(chunk, now = Date.now()) {
      const window = markerTail + chunk;
      const scan = scanAgentFinishedTail(markerTail, chunk);
      markerTail = scan.tail;
      if (!scan.hit) {
        if (now < staleReplyUntil) trackQueries(chunk);
        return false;
      }
      // Proof the agent is gone: the next stray report resets at once, and its replies to
      // terminal queries are dropped for a short while. Queries before the marker were the
      // agent's; only those printed after it are waited on.
      agentFinished = true;
      staleReplyUntil = now + STALE_REPLY_WINDOW_MS;
      clearQueries();
      const after = window.lastIndexOf(AGENT_FINISHED_MARKER) + AGENT_FINISHED_MARKER.length;
      trackQueries(window.slice(after));
      return true;
    },
  };
}

/** Longest unfinished line kept (characters); older text is dropped from the front. */
export const LINE_BUFFER_MAX = 4096;

export interface CommandLineBuffer {
  /** Feed what was sent to the shell (keys, or a paste without its trailing newline). */
  track(data: string): void;
  /**
   * The line `data` submits, read BEFORE `track(data)`: the pending text plus `data` when it
   * contains Enter, else "".
   */
  submitted(data: string): string;
  /** The unfinished line (for tests and diagnostics). */
  pending(): string;
}

/**
 * The command line being typed, in memory only. It is never persisted: it cannot tell a password
 * typed at a no-echo prompt, or text typed into a TUI, from a command (SEC-06).
 */
export function createCommandLineBuffer(): CommandLineBuffer {
  let line = "";
  return {
    track(data) {
      // Enter or a multi-line chunk / paste: keep only the unfinished last line.
      if (data.includes("\r") || data.includes("\n")) {
        const parts = (line + data).split(/\r\n|\r|\n/);
        line = (parts[parts.length - 1] || "").slice(-LINE_BUFFER_MAX);
        return;
      }
      // Ctrl+C / Ctrl+U cancel the line.
      if (data === "\x03" || data === "\x15") {
        line = "";
        return;
      }
      // Ctrl+W deletes the last word.
      if (data === "\x17") {
        line = line.replace(/[^ \t\n]+\s*$/, "");
        return;
      }
      // Backspace / DEL.
      if (data === "\x7f" || data === "\b") {
        line = line.slice(0, -1);
        return;
      }
      // Escape sequences (arrows, Alt combos) and other control characters are not text.
      if (data.startsWith("\x1b")) return;
      // eslint-disable-next-line no-control-regex -- control characters are matched on purpose, to reject them
      if (/[\x00-\x1f]/.test(data)) return;
      line = (line + data).slice(-LINE_BUFFER_MAX);
    },
    submitted(data) {
      return data.includes("\r") || data.includes("\n") ? `${line} ${data}` : "";
    },
    pending() {
      return line;
    },
  };
}
