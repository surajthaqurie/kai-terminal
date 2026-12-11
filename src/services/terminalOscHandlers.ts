/**
 * The OSC handlers a terminal pane registers on xterm's parser (ARCH2-01: lifted out of the
 * TerminalView mount effect so their contract is tested directly, see
 * src/__tests__/terminalOscHandlers.test.ts).
 */
import { CODE_MODE_OSC, parseCodeModeSignal } from "../core/codeModeSignal";
import { TEAMS_OSC, parseTeamsSignal } from "../core/teamsSignal";

/** The part of xterm's `term.parser` these handlers use. */
export interface OscParser {
  registerOscHandler(ident: number, callback: (data: string) => boolean): { dispose(): void };
}

/**
 * Kai's own OSC 1337 signals, carried on the pane's output stream:
 * - Code Mode: the `kai <agent>` CLI announces start/end on its stdout (`path` while active,
 *   `null` when it ends);
 * - `kai teams` reports its unread count, for the tab badge.
 *
 * Each handler returns true only for its own payload, so anything else (an iTerm2 `File=`
 * image) falls through to the next handler. xterm calls the NEWEST handler for an identifier
 * first, and the image add-on's OSC 1337 handler claims every payload it cannot parse, so these
 * must be registered again after that add-on loads (TerminalView does).
 */
export function registerKaiSignalHandlers(
  parser: OscParser,
  on: { codeMode: (path: string | null) => void; teamsUnread: (count: number) => void }
): void {
  parser.registerOscHandler(CODE_MODE_OSC, (data) => {
    const signal = parseCodeModeSignal(data);
    if (signal) on.codeMode(signal.active ? signal.path : null);
    return signal !== null;
  });
  parser.registerOscHandler(TEAMS_OSC, (data) => {
    const count = parseTeamsSignal(data);
    if (count !== null) on.teamsUnread(count);
    return count !== null;
  });
}

/**
 * OSC 7 (bash, zsh, fish) and OSC 9;9 (Windows Terminal / ConEmu) folder reports. A report is
 * only a SIGNAL to re-read the folder from the backend, which has checked it: anything that can
 * print to the terminal (a `cat`ed file, a remote `ssh` shell) can write these sequences, and
 * taking their path at face value would let it choose the folder the git panel and new tabs use
 * (SEC-12). The path in the sequence is never passed on. Both handlers return false, so xterm's
 * own handling (and any other handler) still runs.
 */
export function registerFolderReportHandlers(parser: OscParser, folderReported: () => void): void {
  parser.registerOscHandler(7, () => {
    folderReported();
    return false;
  });
  parser.registerOscHandler(9, (data) => {
    if (data.startsWith("9;")) folderReported();
    return false;
  });
}
