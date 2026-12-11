import { describe, expect, it } from "vitest";
import {
  AGENT_FINISHED_MARKER,
  STALE_REPLY_WINDOW_MS,
  terminalQueries,
  terminalReplyKind,
} from "../services/terminalModes";
import {
  LINE_BUFFER_MAX,
  createCommandLineBuffer,
  createGhostInputGuard,
} from "../services/terminalInput";

/**
 * What a pane does with typed input before the shell sees it (lifted out of TerminalView in
 * Phase 5): the ghost-typing guard and the in-memory command line used for `cd` detection.
 */
const MOUSE_REPORT = "\x1b[<35;10;5M";
const FOCUS_IN = "\x1b[I";
const CPR_REPLY = "\x1b[12;1R";
const normal = () => false;
const alternate = () => true;

describe("createGhostInputGuard", () => {
  it("passes ordinary keys through untouched", () => {
    const g = createGhostInputGuard();
    expect(g.filterInput("ls -la\r", normal)).toEqual({ forward: "ls -la\r", resetModes: false });
  });

  it("drops stray mouse/focus reports at a shell prompt, resetting modes only on the second", () => {
    const g = createGhostInputGuard();
    expect(g.filterInput(`a${MOUSE_REPORT}`, normal)).toEqual({ forward: "a", resetModes: false });
    expect(g.filterInput(FOCUS_IN, normal)).toEqual({ forward: "", resetModes: true });
  });

  it("leaves every report alone on the alternate screen and forgets earlier strays", () => {
    const g = createGhostInputGuard();
    g.filterInput(MOUSE_REPORT, normal); // one stray counted
    expect(g.filterInput(MOUSE_REPORT, alternate)).toEqual({
      forward: MOUSE_REPORT,
      resetModes: false,
    });
    // Back at the prompt the count started again: the first stray only drops.
    expect(g.filterInput(MOUSE_REPORT, normal).resetModes).toBe(false);
  });

  it("resets at the first stray once the agent-finished marker proved the TUI is gone", () => {
    const g = createGhostInputGuard();
    expect(g.observeOutput(`done\r\n${AGENT_FINISHED_MARKER}\r\n`)).toBe(true);
    expect(g.filterInput(MOUSE_REPORT, normal)).toEqual({ forward: "", resetModes: true });
  });

  it("finds the marker when it is split across two output chunks", () => {
    const g = createGhostInputGuard();
    const cut = 7;
    expect(g.observeOutput(`x ${AGENT_FINISHED_MARKER.slice(0, cut)}`)).toBe(false);
    expect(g.observeOutput(AGENT_FINISHED_MARKER.slice(cut))).toBe(true);
  });

  it("reset() starts a fresh shell unpenalised (no count, no marker, no split tail)", () => {
    const g = createGhostInputGuard();
    g.observeOutput(AGENT_FINISHED_MARKER.slice(0, 7));
    g.filterInput(MOUSE_REPORT, normal);
    g.reset();
    expect(g.filterInput(MOUSE_REPORT, normal).resetModes).toBe(false);
    expect(g.observeOutput(AGENT_FINISHED_MARKER.slice(7))).toBe(false);
  });

  it("passes input through when the screen type cannot be read (emulator going away)", () => {
    const g = createGhostInputGuard();
    const throws = () => {
      throw new Error("disposed");
    };
    expect(g.filterInput(MOUSE_REPORT, throws)).toEqual({
      forward: MOUSE_REPORT,
      resetModes: false,
    });
  });

  it("drops a query reply together with a stray report inside the post-agent window", () => {
    const g = createGhostInputGuard();
    g.observeOutput(AGENT_FINISHED_MARKER, 1_000);
    expect(g.filterInput(`${CPR_REPLY}${MOUSE_REPORT}`, normal, 2_000).forward).toBe("");
    // After the window a reply is not special any more.
    const later = 1_000 + STALE_REPLY_WINDOW_MS + 1;
    expect(g.filterInput(`${CPR_REPLY}${MOUSE_REPORT}`, normal, later).forward).toBe(CPR_REPLY);
  });

  it("drops a query reply on its own inside the post-agent window (P5-N1)", () => {
    const g = createGhostInputGuard();
    g.observeOutput(AGENT_FINISHED_MARKER, 1_000);
    // Nothing is left to send: TerminalView writes nothing to the PTY.
    expect(g.filterInput(CPR_REPLY, normal, 2_000)).toEqual({ forward: "", resetModes: false });
    // Typed text around a reply survives; only the reply goes.
    expect(g.filterInput(`ls${CPR_REPLY}\r`, normal, 2_000).forward).toBe("ls\r");
    // A reply alone is not a stray report: the emulator's modes are left alone.
    expect(g.filterInput(CPR_REPLY, normal, 2_000).resetModes).toBe(false);
  });

  it("passes a reply through outside the post-agent window, and on the alternate screen", () => {
    const g = createGhostInputGuard();
    expect(g.filterInput(CPR_REPLY, normal, 2_000).forward).toBe(CPR_REPLY); // no agent exited
    g.observeOutput(AGENT_FINISHED_MARKER, 1_000);
    const later = 1_000 + STALE_REPLY_WINDOW_MS + 1;
    expect(g.filterInput(CPR_REPLY, normal, later).forward).toBe(CPR_REPLY);
    g.observeOutput(AGENT_FINISHED_MARKER, 5_000);
    // A TUI running again on the alternate screen asked for it: it must arrive.
    expect(g.filterInput(CPR_REPLY, () => true, 6_000).forward).toBe(CPR_REPLY);
  });
});

/**
 * R7: inside the post-agent window every query reply was dropped, also the reply to a query the
 * shell made after the agent had gone (PSReadLine asks where the cursor is when it draws the
 * prompt). The shell then waited for an answer that never came. A reply now passes when a query
 * of its kind was printed after the marker and is still waiting.
 */
describe("replies to queries made after the agent finished (R7)", () => {
  const DA1 = "\x1b[c";
  const DA1_REPLY = "\x1b[?1;2c";
  const DA2_REPLY = "\x1b[>0;276;0c";
  const BG_QUERY = "\x1b]11;?\x07";
  const BG_REPLY = "\x1b]11;rgb:0000/0000/0000\x1b\\";
  const DECRQM = "\x1b[?2004$p";
  const DECRQM_REPLY = "\x1b[?2004;2$y";

  it("lets the reply to a cursor query printed after the marker through, once", () => {
    const g = createGhostInputGuard();
    g.observeOutput(`${AGENT_FINISHED_MARKER}\r\nPS C:\\> \x1b[6n`, 1_000);
    expect(g.filterInput(CPR_REPLY, normal, 1_500).forward).toBe(CPR_REPLY);
    // Answered: a second reply has no query waiting, so it is a leftover again.
    expect(g.filterInput(CPR_REPLY, normal, 1_600).forward).toBe("");
  });

  it("still drops the agent's replies: queries before the marker do not count", () => {
    const g = createGhostInputGuard();
    g.observeOutput(`\x1b[6n${DA1}${BG_QUERY}${AGENT_FINISHED_MARKER}\r\n`, 1_000);
    expect(g.filterInput(`${CPR_REPLY}${DA1_REPLY}${BG_REPLY}`, normal, 1_500).forward).toBe("");
  });

  it("matches a reply to its own kind of query only", () => {
    const g = createGhostInputGuard();
    g.observeOutput(AGENT_FINISHED_MARKER, 1_000);
    g.observeOutput(`${DA1}${BG_QUERY}`, 1_100);
    // DA2 and cursor replies were not asked for; DA1 and the background colour were.
    expect(
      g.filterInput(`${DA2_REPLY}${DA1_REPLY}${CPR_REPLY}${BG_REPLY}`, normal, 1_200).forward
    ).toBe(`${DA1_REPLY}${BG_REPLY}`);
  });

  it("finds a query split across two output chunks", () => {
    const g = createGhostInputGuard();
    g.observeOutput(AGENT_FINISHED_MARKER, 1_000);
    g.observeOutput(`prompt ${DECRQM.slice(0, 5)}`, 1_100);
    g.observeOutput(`${DECRQM.slice(5)} more`, 1_150);
    expect(g.filterInput(DECRQM_REPLY, normal, 1_200).forward).toBe(DECRQM_REPLY);
  });

  it("finds a query in the same chunk as the marker, and forgets queries on a new marker", () => {
    const g = createGhostInputGuard();
    g.observeOutput(`${AGENT_FINISHED_MARKER}\x1b[6n`, 1_000);
    // Another agent run ends before the reply came: its queries were that agent's.
    g.observeOutput(AGENT_FINISHED_MARKER, 2_000);
    expect(g.filterInput(CPR_REPLY, normal, 2_100).forward).toBe("");
  });

  it("a fresh shell starts with no query waiting", () => {
    const g = createGhostInputGuard();
    g.observeOutput(`${AGENT_FINISHED_MARKER}\x1b[6n`, 1_000);
    g.reset();
    g.observeOutput(AGENT_FINISHED_MARKER, 1_100);
    expect(g.filterInput(CPR_REPLY, normal, 1_200).forward).toBe("");
  });

  it("names every query kind and the reply that answers it", () => {
    expect(
      terminalQueries(
        "\x1b[c\x1b[0c\x1b[>c\x1b[>0c\x1b[=c\x1b[6n\x1b[?1$p\x1b[?u\x1b[>q\x1b]4;1;?\x07\x1b]10;?\x1b\\\x1b]12;?\x07"
      )
    ).toEqual([
      "da1",
      "da1",
      "da2",
      "da2",
      "da3",
      "cpr",
      "decrqm",
      "kitty-keys",
      "xtversion",
      "osc4",
      "osc10",
      "osc12",
    ]);
    // Ordinary output is not a query: colours, cursor moves, a colour being SET.
    expect(terminalQueries("\x1b[0m\x1b[2J\x1b[H\x1b]11;rgb:1/2/3\x07\x1b[5n")).toEqual([]);
    expect(
      [
        DA1_REPLY,
        DA2_REPLY,
        "\x1bP!|00000000\x1b\\",
        CPR_REPLY,
        DECRQM_REPLY,
        "\x1b[?1u",
        "\x1bP>|xterm.js(5.5.0)\x1b\\",
        "\x1b]4;1;rgb:cd/00/00\x07",
        "\x1b]10;rgb:ffff/ffff/ffff\x07",
        BG_REPLY,
      ].map(terminalReplyKind)
    ).toEqual([
      "da1",
      "da2",
      "da3",
      "cpr",
      "decrqm",
      "kitty-keys",
      "xtversion",
      "osc4",
      "osc10",
      "osc11",
    ]);
  });
});

describe("createCommandLineBuffer (in memory only, for cd detection)", () => {
  it("collects typed text and reports the submitted line on Enter", () => {
    const b = createCommandLineBuffer();
    for (const ch of "cd src") b.track(ch);
    expect(b.submitted("\r")).toBe("cd src \r");
    b.track("\r");
    expect(b.pending()).toBe("");
    expect(b.submitted("x")).toBe("");
  });

  it("applies line-editing keys", () => {
    const b = createCommandLineBuffer();
    b.track("git checkout main");
    b.track("\x7f"); // Backspace
    expect(b.pending()).toBe("git checkout mai");
    b.track("\x17"); // Ctrl+W
    expect(b.pending()).toBe("git checkout ");
    b.track("\x15"); // Ctrl+U
    expect(b.pending()).toBe("");
    b.track("echo hi");
    b.track("\x03"); // Ctrl+C
    expect(b.pending()).toBe("");
  });

  it("ignores escape sequences and control characters", () => {
    const b = createCommandLineBuffer();
    b.track("ls");
    b.track("\x1b[A"); // arrow up
    b.track("\x01"); // Ctrl+A
    expect(b.pending()).toBe("ls");
  });

  it("keeps only the unfinished last line of a multi-line paste, bounded in size", () => {
    const b = createCommandLineBuffer();
    b.track("one\ntwo\r\nthr");
    expect(b.pending()).toBe("thr");
    b.track("x".repeat(LINE_BUFFER_MAX + 50));
    expect(b.pending()).toHaveLength(LINE_BUFFER_MAX);
  });
});
