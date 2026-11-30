import { describe, expect, it } from "vitest";
import { unreadPeerMessages } from "../services/sharedPeerSeen";
import { messageCount, baselineSeen, unreadByDevice } from "../services/sharedAgentUnread";
import { emptyUsage, readPeerMessages, type PeerMessage } from "../core/sharedAgent/types";

const msg = (id: string, from: PeerMessage["from"], at: string): PeerMessage => ({
  id,
  from,
  text: id,
  at,
});

describe("messages between connected PCs", () => {
  const thread = [
    msg("a", "host", "2026-11-30T10:00:00.000Z"),
    msg("b", "pc", "2026-11-30T10:01:00.000Z"),
    msg("c", "host", "2026-11-30T10:02:00.000Z"),
  ];

  it("counts only the other side's messages newer than what was seen", () => {
    expect(unreadPeerMessages(thread, undefined, "pc")).toBe(2);
    expect(unreadPeerMessages(thread, "2026-11-30T10:00:00.000Z", "pc")).toBe(1);
    expect(unreadPeerMessages(thread, "2026-11-30T10:02:00.000Z", "pc")).toBe(0);
    expect(unreadPeerMessages(undefined, undefined, "pc")).toBe(0);
  });

  it("drops malformed messages from a host's reply", () => {
    expect(
      readPeerMessages([
        thread[0],
        { id: "bad id!", from: "pc", text: "x", at: "" },
        { id: "z", from: "agent", text: "x", at: "" },
        { id: "y", from: "pc", text: "", at: "" },
        null,
      ])
    ).toEqual([thread[0]]);
    expect(readPeerMessages("nope")).toEqual([]);
  });

  it("counts what a PC's owner writes in the host's unread badge, but not old messages", () => {
    const usage = { ...emptyUsage(), runs: 2 };
    const device = { id: "d1", usage, activeRunId: null, messages: thread };
    expect(messageCount(device)).toBe(3);
    // First time this PC is seen: everything it already sent counts as read.
    const seen = baselineSeen([device], {});
    expect(unreadByDevice([device], seen)).toEqual({});
    const later = { ...device, messages: [...thread, msg("d", "pc", "2026-11-30T10:03:00.000Z")] };
    expect(unreadByDevice([later], seen)).toEqual({ d1: 1 });
    // The host's own messages never count.
    const own = { ...device, messages: [...thread, msg("e", "host", "2026-11-30T10:04:00.000Z")] };
    expect(unreadByDevice([own], seen)).toEqual({});
  });
});
