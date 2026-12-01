import { useEffect, useState } from "react";
import type { JoinedHost, ShareStatus } from "../core/sharedAgent/types";
import {
  getShareStatus,
  onSharedAgentEvent,
  peekShareStatus,
} from "../services/sharedAgentService";
import { observeShareDevices, totalUnread, useUnreadByDevice } from "../services/sharedAgentUnread";

export interface SharingSummary {
  on: boolean;
  connected: number;
  internet: boolean;
  /** New messages from connected PCs that nobody has opened yet. */
  unread: number;
  /** This PC is connected to another PC's agent, and that PC answers. */
  using: boolean;
}

/** Last known "using", so a dot mounted later (a tab, the panel) starts right, not blank. */
let lastUsing = false;

/** Connected to a joined PC that is online (one is connected at a time). */
export const isUsingHost = (hosts: readonly JoinedHost[] | null): boolean =>
  Boolean(hosts?.some((h) => h.connected && h.active && h.online === true));

export const summarizeSharing = (
  share: ShareStatus | null,
  unread = 0,
  using = false
): SharingSummary => ({
  unread,
  using,
  on: share?.enabled === true,
  connected: share?.devices.filter((d) => d.state === "connected").length ?? 0,
  internet: Boolean(share?.enabled && share.publicUrl),
});

/**
 * Whether "Share my agents" is on, and whether this PC is connected to another
 * PC's agent, for the activity dot (title bar, AI CLI Providers tabs).
 *
 * Sharing is always off when Kai starts, so nothing is asked of the engine
 * until it reports a change: then this follows its "share" events, and an
 * engine that stops means sharing is off.
 */
export function useSharingStatus(): SharingSummary {
  const [share, setShare] = useState<ShareStatus | null>(peekShareStatus);
  const [using, setUsing] = useState(lastUsing);

  useEffect(() => {
    let off = () => {};
    let cancelled = false;
    void onSharedAgentEvent((e) => {
      if (e.event === "service_exit") {
        setShare(null);
        lastUsing = false;
        setUsing(false);
        observeShareDevices(null);
      }
      if (e.event === "hosts") {
        lastUsing = isUsingHost(e.hosts);
        setUsing(lastUsing);
      }
      if (e.event !== "share") return;
      void getShareStatus().then((r) => {
        if (cancelled || !r.ok) return;
        setShare(r.value);
        observeShareDevices(r.value.devices);
      });
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else off = unlisten;
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  const unread = totalUnread(useUnreadByDevice());
  return summarizeSharing(share, unread, using);
}
