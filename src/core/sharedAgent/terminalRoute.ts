/**
 * "Use in terminal": the joined PC whose agents `kai claude` / `kai opencode`
 * use inside Kai Terminal, chosen with a switch in the Shared Agent panel and
 * kept until it is switched off (or that PC is left).
 *
 * Kept in `~/.kai/shared-agent/terminal.json` so the CLI, a separate process,
 * reads it without asking the app. It holds only a joined PC's local id.
 */
import fs from "fs";
import path from "path";
import { atomicWriteJson } from "../registry";

interface TerminalRouteFile {
  version: 1;
  hostId: string | null;
}

export const terminalRouteFile = (dir: string): string => path.join(dir, "terminal.json");

/** The joined PC the terminal uses, or null (off). */
export function readTerminalRoute(dir: string): string | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(terminalRouteFile(dir), "utf8")
    ) as Partial<TerminalRouteFile>;
    return parsed?.version === 1 && typeof parsed.hostId === "string" && parsed.hostId
      ? parsed.hostId
      : null;
  } catch {
    return null;
  }
}

/** Turns "Use in terminal" on for one joined PC, or off with null. */
export function writeTerminalRoute(dir: string, hostId: string | null): void {
  const data: TerminalRouteFile = { version: 1, hostId };
  atomicWriteJson(terminalRouteFile(dir), data);
}
