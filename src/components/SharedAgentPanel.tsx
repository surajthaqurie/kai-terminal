import { FC, useState } from "react";
import { MessagesSquare, Share2, ShieldAlert } from "lucide-react";
import { SharedAgentReceive } from "./SharedAgentReceive";
import { SharedAgentShare } from "./SharedAgentShare";
import { totalUnread, useUnreadByDevice } from "../services/sharedAgentUnread";
import { useSharingStatus } from "../hooks/useSharingStatus";
import { ActivityColorsButton, ActivityDot } from "./SharedAgentActivity";

type Mode = "receive" | "share";

interface Props {
  /** True while the Shared Agent tab is the one showing. */
  active: boolean;
}

/**
 * The "Shared Agent" tab of AI CLI Providers: share this PC's agents (shown
 * first), or use another PC's. Both halves stay mounted once opened (hidden when not showing), so a
 * chat in progress is not lost by looking at the other half.
 */
export const SharedAgentPanel: FC<Props> = ({ active }) => {
  const [mode, setMode] = useState<Mode>("share");
  const unread = totalUnread(useUnreadByDevice());
  const sharing = useSharingStatus();
  return (
    <div
      className="modal-body sa-panel"
      role="tabpanel"
      aria-labelledby="ai-cli-tab-shared"
      hidden={!active}
      style={{ display: active ? "flex" : "none" }}
    >
      <div className="sa-top">
        <div className="sa-seg" role="tablist" aria-label="Shared agent mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "share"}
            className={mode === "share" ? "active" : ""}
            onClick={() => setMode("share")}
          >
            <Share2 size={13} aria-hidden="true" />
            Share my agent
            <ActivityDot state={sharing.on ? "share" : null} />
            {unread > 0 && (
              <span
                className="sa-unread-dot"
                role="status"
                aria-label={`${unread} new message${unread === 1 ? "" : "s"}`}
              />
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "receive"}
            className={mode === "receive" ? "active" : ""}
            onClick={() => setMode("receive")}
          >
            <MessagesSquare size={13} aria-hidden="true" />
            Use a shared agent
            <ActivityDot state={sharing.using ? "use" : null} />
          </button>
        </div>
        <ActivityColorsButton />
        <p
          className="sa-trust"
          role="note"
          title="Traffic is plain HTTP. Use only on a network you trust, and never port-forward."
        >
          <ShieldAlert size={12} aria-hidden="true" />
          Trusted networks only
        </p>
      </div>
      <div className="sa-mode" hidden={mode !== "share"}>
        <SharedAgentShare active={active && mode === "share"} />
      </div>
      <div className="sa-mode" hidden={mode !== "receive"}>
        <SharedAgentReceive active={active && mode === "receive"} />
      </div>
    </div>
  );
};
