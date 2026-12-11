// @vitest-environment jsdom
/**
 * The OSC handlers a terminal pane registers (src/services/terminalOscHandlers.ts), on a REAL
 * xterm parser: what reaches the pane, what is passed through, and what is never trusted.
 */
import { describe, it, expect } from "vitest";
import { Terminal } from "@xterm/xterm";
import { buildCodeModeSignal } from "../core/codeModeSignal";
import { buildTeamsSignal } from "../core/teamsSignal";
import {
  registerFolderReportHandlers,
  registerKaiSignalHandlers,
} from "../services/terminalOscHandlers";

const write = (term: Terminal, data: string) =>
  new Promise<void>((resolve) => term.write(data, resolve));

const ESC = "\u001b";
const BEL = "\u0007";

function pane() {
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const seen = { codeMode: [] as Array<string | null>, unread: [] as number[], folderChecks: 0 };
  registerFolderReportHandlers(term.parser, () => {
    seen.folderChecks += 1;
  });
  registerKaiSignalHandlers(term.parser, {
    codeMode: (path) => seen.codeMode.push(path),
    teamsUnread: (count) => seen.unread.push(count),
  });
  const text = () => term.buffer.active.getLine(0)?.translateToString(true) ?? "";
  return { term, seen, text };
}

describe("Kai signal handlers", () => {
  it("report Code Mode start/stop and the Teams unread count, without showing the bytes", async () => {
    const { term, seen, text } = pane();
    await write(
      term,
      `A${buildCodeModeSignal("/work/app")}B${buildTeamsSignal(3)}C${buildCodeModeSignal(null)}D`
    );
    expect(seen.codeMode).toEqual(["/work/app", null]);
    expect(seen.unread).toEqual([3]);
    expect(text()).toBe("ABCD");
    term.dispose();
  });

  it("pass on an OSC 1337 payload that is not theirs (an iTerm2 image)", async () => {
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const reachedOlderHandler: string[] = [];
    // An older handler on the same identifier, standing in for anything registered earlier.
    term.parser.registerOscHandler(1337, (data) => {
      reachedOlderHandler.push(data);
      return true;
    });
    const seen: Array<string | number | null> = [];
    registerKaiSignalHandlers(term.parser, {
      codeMode: (p) => seen.push(p),
      teamsUnread: (n) => seen.push(n),
    });
    await write(term, `${ESC}]1337;File=name=eC5wbmc=;inline=1:AAAA${BEL}`);
    expect(seen).toEqual([]);
    expect(reachedOlderHandler).toEqual(["File=name=eC5wbmc=;inline=1:AAAA"]);
    term.dispose();
  });

  it("ignore a malformed Kai payload instead of reporting garbage", async () => {
    const { term, seen } = pane();
    await write(term, `${ESC}]1337;KaiCodeMode=bogus${BEL}`);
    expect(seen.codeMode).toEqual([]);
    expect(seen.unread).toEqual([]);
    term.dispose();
  });
});

describe("folder report handlers (OSC 7, OSC 9;9)", () => {
  it("treat a report only as a signal to re-read the folder from the backend", async () => {
    const { term, seen, text } = pane();
    await write(term, `${ESC}]7;file://evil-host/etc${BEL}`);
    await write(term, `${ESC}]9;9;C:\\Windows\\System32${BEL}`);
    // The handlers get no path to pass on: the callback takes no argument at all (SEC-12).
    expect(seen.folderChecks).toBe(2);
    expect(text()).toBe("");
    term.dispose();
  });

  it("ignore other OSC 9 messages (desktop notifications)", async () => {
    const { term, seen } = pane();
    await write(term, `${ESC}]9;Build finished${BEL}`);
    expect(seen.folderChecks).toBe(0);
    term.dispose();
  });

  it("leave the sequence unclaimed so other handlers still run", async () => {
    const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
    const older: string[] = [];
    term.parser.registerOscHandler(7, (data) => {
      older.push(data);
      return true;
    });
    let checks = 0;
    registerFolderReportHandlers(term.parser, () => {
      checks += 1;
    });
    await write(term, `${ESC}]7;file:///home/me${BEL}`);
    expect(checks).toBe(1);
    expect(older).toEqual(["file:///home/me"]);
    term.dispose();
  });
});
