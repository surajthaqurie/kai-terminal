import { describe, expect, it } from "vitest";
import { busyTabsOf, describeClose, liveSessionIds, panesAtRisk } from "../services/closeGuard";
import { ALL_SESSIONS, unknownReport, type WorkReport } from "../services/runningWork";

const report = (running: string[] = [], unknown: string[] = [], idle = 0): WorkReport => ({
  sessions: running.length + unknown.length + idle,
  running,
  unknown,
});

describe("liveSessionIds", () => {
  it("keeps only panes with a live shell, without duplicates", () => {
    const ids: Record<string, string | null> = { a: "s1", b: null, c: "s1", d: "s2" };
    expect(liveSessionIds(["a", "b", "c", "d", "missing"], (p) => ids[p])).toEqual(["s1", "s2"]);
  });
});

describe("panesAtRisk", () => {
  const ids: Record<string, string | null> = { a: "s1", b: "s2", c: null, d: "s3", e: "s1" };
  const of = (p: string) => ids[p];

  it("returns the running panes in the order asked, once per session", () => {
    expect(panesAtRisk(["a", "b", "c", "d", "e"], of, report(["s3", "s1"], [], 1))).toEqual({
      running: ["a", "d"],
      unknown: [],
    });
  });

  it("names the panes whose state could not be determined", () => {
    expect(panesAtRisk(["a", "b", "d"], of, report(["s1"], ["s3"], 1))).toEqual({
      running: ["a"],
      unknown: ["d"],
    });
  });

  it("protects every live pane when the check itself failed (REL2: unknown is never idle)", () => {
    expect(panesAtRisk(["a", "b", "c"], of, unknownReport(["s1", "s2"]))).toEqual({
      running: [],
      unknown: ["a", "b"],
    });
    expect(panesAtRisk(["a", "b", "c"], of, unknownReport([ALL_SESSIONS]))).toEqual({
      running: [],
      unknown: ["a", "b"],
    });
  });

  it("puts nothing at risk when every shell is idle", () => {
    expect(panesAtRisk(["a", "b"], of, report([], [], 2))).toEqual({ running: [], unknown: [] });
  });
});

describe("describeClose", () => {
  it("names what is being closed and how many commands end", () => {
    expect(describeClose("tab", 1)).toMatchObject({
      title: "Close this tab?",
      confirmLabel: "Close tab",
    });
    expect(describeClose("tab", 1).message).toContain("a command that is still running");
    expect(describeClose("tab", 3).message).toContain("3 commands that are still running");
    expect(describeClose("pane", 1).confirmLabel).toBe("Close pane");
    expect(describeClose("window", 2).message).toContain("closes the window");
    expect(describeClose("workspace", 2).confirmLabel).toBe("Load workspace");
  });

  it("says plainly when Kai could not check a terminal", () => {
    const pane = describeClose("pane", 0, 1);
    expect(pane.message).toContain("could not check");
    expect(pane.message).toContain("anything running there");
    expect(describeClose("tab", 1, 2).message).toContain(
      "a command that is still running, and 2 terminals Kai could not check"
    );
  });

  it("asks before an update or a quit, counting work in other windows too", () => {
    const update = describeClose("update", 2, 0, 1);
    expect(update.title).toBe("Install the update now?");
    expect(update.confirmLabel).toBe("Install and restart");
    expect(update.message).toContain("2 commands that are still running (1 in another window)");
    expect(update.message).toContain("the update stays ready to install");

    const quit = describeClose("quit", 1, 0, 3);
    expect(quit).toMatchObject({ title: "Quit Kai?", confirmLabel: "Quit Kai" });
    expect(quit.message).toContain("(3 in other windows)");
    expect(describeClose("quit", 1).message).not.toContain("window)");
  });
});

describe("busyTabsOf", () => {
  const tabs = [
    { id: "t1", title: "api-server", color: "blue", panes: [{ id: "a" }, { id: "b" }] },
    { id: "t2", title: "idle", panes: [{ id: "c" }] },
    { id: "t3", title: "db", panes: [{ id: "d" }] },
  ];

  it("lists only tabs with running commands, in tab order, with a count each", () => {
    expect(busyTabsOf(tabs, ["d", "a", "b"])).toEqual([
      { id: "t1", title: "api-server", color: "blue", running: 2 },
      { id: "t3", title: "db", color: undefined, running: 1 },
    ]);
    expect(busyTabsOf(tabs, [])).toEqual([]);
  });

  it("lists tabs with terminals that could not be checked as well", () => {
    expect(busyTabsOf(tabs, ["a"], ["c", "b"])).toEqual([
      { id: "t1", title: "api-server", color: "blue", running: 1, unknown: 1 },
      { id: "t2", title: "idle", color: undefined, running: 0, unknown: 1 },
    ]);
  });
});
