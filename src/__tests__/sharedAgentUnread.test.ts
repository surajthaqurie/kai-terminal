// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  baselineSeen,
  markDeviceSeen,
  messageCount,
  observeShareDevices,
  resetUnreadForTests,
  totalUnread,
  unreadByDevice,
} from "../services/sharedAgentUnread";
import { emptyUsage, type ShareDevice } from "../core/sharedAgent/types";

const pc = (id: string, runs: number, activeRunId: string | null = null): ShareDevice => ({
  id,
  name: id,
  address: "10.0.0.2",
  state: "connected",
  lastSeen: "",
  usage: { ...emptyUsage(), runs },
  activeRunId,
  grants: {
    agents: { claude: false, opencode: false },
    models: {},
    maxMinutes: 10,
    terminal: false,
  },
});

describe("unread messages from connected PCs (pure)", () => {
  it("counts a running prompt as soon as it starts", () => {
    expect(messageCount(pc("a", 2))).toBe(2);
    expect(messageCount(pc("a", 2, "r"))).toBe(3);
  });

  it("treats a newly met PC's history as seen, but not what it is running now", () => {
    expect(baselineSeen([pc("a", 4), pc("b", 1, "r")], {})).toEqual({ a: 4, b: 1 });
  });

  it("forgets removed PCs and lowers a seen count above the current one", () => {
    expect(baselineSeen([pc("a", 1)], { a: 9, gone: 3 })).toEqual({ a: 1 });
  });

  it("reports only PCs with something new", () => {
    const by = unreadByDevice([pc("a", 5), pc("b", 2), pc("c", 1)], { a: 3, b: 2 });
    expect(by).toEqual({ a: 2 });
    expect(totalUnread({ a: 2, b: 3 })).toBe(5);
  });
});

describe("unread store", () => {
  beforeEach(() => {
    localStorage.clear();
    resetUnreadForTests();
  });

  it("follows the status it is fed and clears a PC once it is opened", () => {
    observeShareDevices([pc("a", 2), pc("b", 0)]);
    observeShareDevices([pc("a", 3, "r"), pc("b", 1)]);
    expect(
      unreadByDevice(
        [pc("a", 3, "r"), pc("b", 1)],
        JSON.parse(localStorage.getItem("kai.sharedAgent.seenMessages")!)
      )
    ).toEqual({ a: 2, b: 1 });
    markDeviceSeen("a");
    expect(JSON.parse(localStorage.getItem("kai.sharedAgent.seenMessages")!)).toEqual({
      a: 4,
      b: 0,
    });
  });
});
