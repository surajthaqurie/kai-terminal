import { useSyncExternalStore } from "react";
import type { ShareDevice } from "../core/sharedAgent/types";

/**
 * New messages from connected PCs: each prompt a PC sends this PC's shared
 * agent counts once (finished runs plus the one running now), and so does each
 * message its owner writes to this PC's owner. What the person
 * has seen is kept per PC, so the title-bar icon, the Shared Agent tab and the
 * PC's row show a red count until that PC is opened.
 */

const KEY = "kai.sharedAgent.seenMessages";

type Seen = Record<string, number>;

type Counted = Pick<ShareDevice, "id" | "usage" | "activeRunId" | "messages">;

/** Messages its owner wrote to this PC's owner. */
const peerCount = (d: Pick<ShareDevice, "messages">): number =>
  d.messages?.filter((m) => m.from === "pc").length ?? 0;

/**
 * Messages a PC has sent so far: prompts (a running one counts as soon as it
 * starts) and what its owner wrote.
 */
export const messageCount = (d: Omit<Counted, "id">): number =>
  (d.usage?.runs ?? 0) + (d.activeRunId ? 1 : 0) + peerCount(d);

/** Unread messages per PC id (only PCs with some), given what has been seen. */
export function unreadByDevice(
  devices: readonly Counted[],
  seen: Readonly<Seen>
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of devices) {
    const base = seen[d.id];
    if (base === undefined) continue;
    const n = messageCount(d) - base;
    if (n > 0) out[d.id] = n;
  }
  return out;
}

/**
 * The seen map after looking at `devices`: a PC met for the first time starts
 * with its finished runs already seen (its history is not "new"), but a prompt
 * running right now is. A seen count above the current one (history cleared)
 * comes down to it. PCs that are gone are forgotten.
 */
export function baselineSeen(devices: readonly Counted[], seen: Readonly<Seen>): Seen {
  const next: Seen = {};
  for (const d of devices) {
    const count = messageCount(d);
    const base = seen[d.id];
    next[d.id] = base === undefined ? (d.usage?.runs ?? 0) + peerCount(d) : Math.min(base, count);
  }
  return next;
}

const sameSeen = (a: Seen, b: Seen): boolean => {
  const ak = Object.keys(a);
  return ak.length === Object.keys(b).length && ak.every((k) => a[k] === b[k]);
};

function load(): Seen {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Seen = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function save(s: Seen): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // Kept in memory for this session.
  }
}

let seen: Seen = load();
let devices: Counted[] = [];
let snapshot: Record<string, number> = {};
const listeners = new Set<() => void>();

function publish(): void {
  const next = unreadByDevice(devices, seen);
  if (!sameSeen(next, snapshot)) {
    snapshot = next;
    listeners.forEach((l) => l());
  }
}

/**
 * Feeds the latest share status in (from whichever view fetched it). null =
 * the service stopped: nothing shows, but what was seen is kept.
 */
export function observeShareDevices(list: readonly ShareDevice[] | null): void {
  if (list === null) {
    devices = [];
    publish();
    return;
  }
  devices = list.map(({ id, usage, activeRunId, messages }) => ({
    id,
    usage,
    activeRunId,
    messages,
  }));
  const next = baselineSeen(devices, seen);
  if (!sameSeen(next, seen)) {
    seen = next;
    save(seen);
  }
  publish();
}

/** The person opened this PC: everything it has sent so far is read. */
export function markDeviceSeen(id: string): void {
  const d = devices.find((x) => x.id === id);
  if (!d) return;
  const count = messageCount(d);
  if (seen[id] === count) return;
  seen = { ...seen, [id]: count };
  save(seen);
  publish();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};

/** Unread messages per PC id; PCs with none are left out. */
export const useUnreadByDevice = (): Record<string, number> =>
  useSyncExternalStore(subscribe, () => snapshot);

/** Every PC's unread messages, added up. */
export const totalUnread = (byDevice: Record<string, number>): number =>
  Object.values(byDevice).reduce((n, v) => n + v, 0);

/** Test hook: forget everything. */
export function resetUnreadForTests(): void {
  seen = {};
  devices = [];
  snapshot = {};
}
