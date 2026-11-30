import { useEffect, useState } from "react";
import type { ShareStatus } from "../core/sharedAgent/types";
import { getShareStatus, onSharedAgentEvent } from "../services/sharedAgentService";
import { observeShareDevices, totalUnread, useUnreadByDevice } from "../services/sharedAgentUnread";

export interface SharingSummary {
  on: boolean;
  connected: number;
  internet: boolean;
  /** New messages from connected PCs that nobody has opened yet. */
  unread: number;
}

export const summarizeSharing = (share: ShareStatus | null, unread = 0): SharingSummary => ({
  unread,
  on: share?.enabled === true,
  connected: share?.devices.filter((d) => d.state === "connected").length ?? 0,
  internet: Boolean(share?.enabled && share.publicUrl),
});

/**
 * Whether "Share my agents" is on, for the title-bar status dot.
 *
 * Sharing is always off when Kai starts, so nothing is asked of the engine
 * until it reports a change: then this follows its "share" events, and an
 * engine that stops means sharing is off.
 */
export function useSharingStatus(): SharingSummary {
  const [share, setShare] = useState<ShareStatus | null>(null);

  useEffect(() => {
    let off = () => {};
    let cancelled = false;
    void onSharedAgentEvent((e) => {
      if (e.event === "service_exit") {
        setShare(null);
        observeShareDevices(null);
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
  return summarizeSharing(share, unread);
}
