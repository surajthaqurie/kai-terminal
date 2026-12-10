import fs from "fs";
import path from "path";
import { describe, expect, it, vi } from "vitest";
import {
  ALL_SESSIONS,
  NO_WORK,
  atRiskIds,
  checkWork,
  coveredBy,
  describeWork,
  isAtRisk,
  parseWorkAtRisk,
  runProtected,
  unknownReport,
  workState,
  type WorkReport,
} from "../services/runningWork";

/**
 * REL2-01/02/03: one running-work policy shared by shell switching, closing, updating and
 * quitting. These pin the policy itself; the features have their own tests.
 */
const report = (running: string[] = [], unknown: string[] = [], idle = 0): WorkReport => ({
  sessions: running.length + unknown.length + idle,
  running,
  unknown,
});

describe("classifying terminal work", () => {
  it("tells no sessions, idle sessions, running work and unknown state apart", () => {
    expect(workState(NO_WORK)).toBe("none");
    expect(workState(report([], [], 2))).toBe("idle");
    expect(workState(report(["a"], [], 1))).toBe("running");
    expect(workState(report([], ["a"]))).toBe("unknown");
    // Running work is the stronger statement when both are present.
    expect(workState(report(["a"], ["b"]))).toBe("running");
  });

  it("protects running and unknown sessions, never idle ones", () => {
    expect(isAtRisk(NO_WORK)).toBe(false);
    expect(isAtRisk(report([], [], 3))).toBe(false);
    expect(isAtRisk(report(["a"]))).toBe(true);
    expect(isAtRisk(report([], ["a"]))).toBe(true);
    expect(atRiskIds(report(["a", "b"], ["c"], 4))).toEqual(["a", "b", "c"]);
  });

  it("a confirmation covers the work it was given for, and work that finished since", () => {
    const now = report(["a"], ["b"]);
    expect(coveredBy(now, ["a", "b"])).toBe(true);
    expect(coveredBy(now, ["a", "b", "gone"])).toBe(true);
    expect(coveredBy(now, ["a"])).toBe(false);
    expect(coveredBy(report([], [], 2), [])).toBe(true);
  });
});

describe("checkWork", () => {
  it("asks about exactly the sessions given, and nothing when there are none", async () => {
    const query = vi.fn(async () => report(["s2"], [], 1));
    expect(await checkWork(query, [])).toEqual(NO_WORK);
    expect(query).not.toHaveBeenCalled();
    expect(await checkWork(query, ["s1", "s2"])).toEqual(report(["s2"], [], 1));
    expect(query).toHaveBeenCalledWith(["s1", "s2"]);
  });

  it("asks about every session in every window when no ids are given", async () => {
    const query = vi.fn(async () => report([], [], 3));
    await checkWork(query);
    expect(query).toHaveBeenCalledWith(undefined);
  });

  it("a failed check never reports idle: everything asked about is unknown", async () => {
    const failing = vi.fn(async () => {
      throw new Error("backend unavailable");
    });
    expect(await checkWork(failing, ["s1", "s2"])).toEqual(unknownReport(["s1", "s2"]));
    expect(isAtRisk(await checkWork(failing))).toBe(true);
    expect((await checkWork(failing)).unknown).toEqual([ALL_SESSIONS]);
  });

  it("a malformed answer is treated like a failed check", async () => {
    for (const answer of [null, [], ["s1"], { running: "s1" }, { sessions: 1, running: [1] }]) {
      expect(await checkWork(async () => answer, ["s1"])).toEqual(unknownReport(["s1"]));
    }
  });
});

describe("parseWorkAtRisk", () => {
  it("reads the backend's refusal, however the error arrives", () => {
    const r = report(["a"], ["b"]);
    const text = `work-at-risk:${JSON.stringify(r)}`;
    expect(parseWorkAtRisk(text)).toEqual(r);
    expect(parseWorkAtRisk(new Error(text))).toEqual(r);
  });

  it("is null for any other error", () => {
    expect(parseWorkAtRisk("Update installer not found.")).toBeNull();
    expect(parseWorkAtRisk("work-at-risk:{not json")).toBeNull();
    expect(parseWorkAtRisk(undefined)).toBeNull();
    expect(parseWorkAtRisk({ message: "x" })).toBeNull();
  });
});

describe("runProtected: the one policy every operation goes through", () => {
  function op(reports: WorkReport[], answers: boolean[] = []) {
    const checks = [...reports];
    const replies = [...answers];
    const calls: string[] = [];
    return {
      calls,
      check: vi.fn(async () => {
        calls.push("check");
        return checks.length > 1 ? checks.shift()! : checks[0];
      }),
      ask: vi.fn(async (r: WorkReport) => {
        calls.push(`ask:${atRiskIds(r).join(",")}`);
        return replies.shift() ?? false;
      }),
      proceed: vi.fn(async (ack: string[]) => {
        calls.push(`proceed:${ack.join(",")}`);
        return "ran";
      }),
    };
  }

  it("goes ahead at once, without a question, when nothing is at risk", async () => {
    const o = op([report([], [], 2)]);
    expect(await runProtected(o)).toEqual({ outcome: "done", value: "ran" });
    expect(o.calls).toEqual(["check", "proceed:"]);
  });

  it("asks when work is running and does nothing at all when the user cancels", async () => {
    const o = op([report(["a"])], [false]);
    expect(await runProtected(o)).toEqual({ outcome: "cancelled" });
    expect(o.proceed).not.toHaveBeenCalled();
  });

  it("asks when the state is unknown, exactly as for running work", async () => {
    const o = op([report([], ["a"])], [false]);
    expect((await runProtected(o)).outcome).toBe("cancelled");
    expect(o.calls).toEqual(["check", "ask:a"]);
    expect(o.proceed).not.toHaveBeenCalled();
  });

  it("runs after the user confirms, naming the sessions they agreed to end", async () => {
    const o = op([report(["a"], ["b"], 1)], [true]);
    expect(await runProtected(o)).toEqual({ outcome: "done", value: "ran" });
    expect(o.calls).toEqual(["check", "ask:a,b", "check", "proceed:a,b"]);
  });

  it("looks again after the answer: work that finished needs no new question", async () => {
    const o = op([report(["a", "b"]), report(["a"], [], 1)], [true]);
    await runProtected(o);
    expect(o.calls).toEqual(["check", "ask:a,b", "check", "proceed:a,b"]);
  });

  it("asks again about work that started while the question was open", async () => {
    const o = op([report(["a"]), report(["a", "c"]), report(["a", "c"])], [true, false]);
    expect((await runProtected(o)).outcome).toBe("cancelled");
    expect(o.calls).toEqual(["check", "ask:a", "check", "ask:a,c"]);
    expect(o.proceed).not.toHaveBeenCalled();
  });

  it("asks again when the backend refuses because more work is at risk now", async () => {
    const o = op([NO_WORK], [true]);
    let refusals = 1;
    o.proceed.mockImplementation(async (ack: string[]) => {
      o.calls.push(`proceed:${ack.join(",")}`);
      if (refusals-- > 0) throw `work-at-risk:${JSON.stringify(report(["late"]))}`;
      return "ran";
    });
    o.check.mockResolvedValueOnce(NO_WORK).mockResolvedValue(report(["late"]));
    expect(await runProtected(o)).toEqual({ outcome: "done", value: "ran" });
    expect(o.calls).toEqual(["proceed:", "ask:late", "proceed:late"]);
  });

  it("passes any other failure on, after doing nothing more", async () => {
    const o = op([NO_WORK]);
    o.proceed.mockRejectedValue(new Error("disk full"));
    await expect(runProtected(o)).rejects.toThrow("disk full");
    expect(o.ask).not.toHaveBeenCalled();
  });

  it("gives up, touching nothing, when work keeps starting", async () => {
    let n = 0;
    const o = op([NO_WORK], [true, true, true, true, true]);
    o.check.mockImplementation(async () => report([`s${n++}`]));
    expect((await runProtected(o)).outcome).toBe("cancelled");
    expect(o.proceed).not.toHaveBeenCalled();
  });
});

describe("describeWork", () => {
  it("counts running commands and terminals that could not be checked", () => {
    expect(describeWork(1, 0)).toBe("a command that is still running");
    expect(describeWork(3, 0)).toBe("3 commands that are still running");
    expect(describeWork(0, 1)).toBe("a terminal Kai could not check for running commands");
    expect(describeWork(2, 2)).toBe(
      "2 commands that are still running, and 2 terminals Kai could not check for running commands"
    );
  });
});

describe("the page and the backend agree on the refusal marker", () => {
  it("uses the same prefix on both sides", () => {
    const rust = fs.readFileSync(
      path.resolve(__dirname, "../../src-tauri/src/running_work.rs"),
      "utf8"
    );
    expect(rust).toContain('pub const WORK_AT_RISK_PREFIX: &str = "work-at-risk:";');
  });
});
