import { useCallback, useSyncExternalStore } from "react";
import type { PeerMessage } from "../core/sharedAgent/types";

/**
 * Messages from a joined PC's owner that this PC has not looked at yet. Kept
 * per joined PC as the time of the newest message seen, in this browser only.
 */

const KEY = "kai.sharedAgent.peerSeen";

type Seen = Record<string, string>;

/** Messages from the other side newer than `seenAt` ("" or missing = none seen). */
export function unreadPeerMessages(
  messages: readonly PeerMessage[] | undefined,
  seenAt: string | undefined,
  me: PeerMessage["from"]
): number {
  if (!messages?.length) return 0;
  return messages.filter((m) => m.from !== me && (!seenAt || m.at > seenAt)).length;
}

function load(): Seen {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Seen = {};
    for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
    return out;
  } catch {
    return {};
  }
}

let seen: Seen = load();
const listeners = new Set<() => void>();

/** Everything in `messages` has been seen for this joined PC. */
export function markPeerSeen(hostId: string, messages: readonly PeerMessage[] | undefined): void {
  const newest = messages?.[messages.length - 1]?.at;
  if (!newest || (seen[hostId] && seen[hostId] >= newest)) return;
  seen = { ...seen, [hostId]: newest };
  try {
    localStorage.setItem(KEY, JSON.stringify(seen));
  } catch {
    // Kept in memory for this session.
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** Unread count for one joined PC's messages, as a function of its id. */
export function usePeerUnread(): (
  hostId: string,
  messages: readonly PeerMessage[] | undefined
) => number {
  const snap = useSyncExternalStore(subscribe, () => seen);
  return useCallback(
    (hostId, messages) => unreadPeerMessages(messages, snap[hostId], "pc"),
    [snap]
  );
}

/** Test hook: forget everything. */
export function resetPeerSeenForTests(): void {
  seen = {};
}
