import { FC, useCallback, useEffect, useRef, useState } from "react";
import { Bot, MessageCircle, PanelLeftClose } from "lucide-react";
import { useJoinedHosts } from "../hooks/useJoinedHosts";
import {
  closeChatWindow,
  emptyChatSnapshot,
  loadChatHandoff,
  saveChatHandoff,
  type ChatSnapshot,
} from "../services/sharedChatWindow";
import { usePeerUnread } from "../services/sharedPeerSeen";
import { SettingsService } from "../services/settingsService";
import { applyThemeToDocument } from "../theme/applyTheme";
import { SharedAgentChat } from "./SharedAgentChat";
import { connectHost } from "../services/sharedAgentService";
import { JoinedPeerMessages } from "./SharedPeerMessages";

type View = NonNullable<ChatSnapshot["view"]>;

/** The window opens in the person's theme (it has none of the app around it to set it). */
function applySavedTheme(): void {
  try {
    const { theme } = SettingsService.loadSettings();
    applyThemeToDocument(theme);
  } catch {
    // The default theme is fine.
  }
}

/**
 * The Shared Agent chat in its own window (`index.html?window=shared-chat`):
 * the AI agent chat or the messages with the person on that PC. It carries on
 * what the panel handed over and hands it back, on the same view, on close.
 */
export const SharedChatWindow: FC = () => {
  const [initial] = useState(loadChatHandoff);
  useEffect(applySavedTheme, []);
  const { hosts, setHosts, loaded, error } = useJoinedHosts(true);
  // One PC is connected at a time: picking a paired one offers Connect.
  const [connecting, setConnecting] = useState(false);
  const onConnect = async (id: string) => {
    setConnecting(true);
    const res = await connectHost(id);
    setConnecting(false);
    if (res.ok) setHosts(res.value);
  };
  const [hostId, setHostId] = useState<string | null>(initial?.hostId ?? null);
  const [view, setView] = useState<View>(initial?.view ?? "agent");
  const [busy, setBusy] = useState(false);
  const peerUnread = usePeerUnread();

  useEffect(() => {
    if (hostId && hosts.some((h) => h.id === hostId)) return;
    if (hosts.length) setHostId(hosts.find((h) => h.connected)?.id ?? hosts[0].id);
  }, [hosts, hostId]);

  // Every change is saved at once, so the panel gets the conversation and the view
  // back however this window is closed (its button, the title bar, Alt+F4).
  const chat = useRef<ChatSnapshot>(initial ?? emptyChatSnapshot(hostId));
  const viewRef = useRef(view);
  viewRef.current = view;
  const onSnapshot = useCallback((s: ChatSnapshot) => {
    chat.current = s;
    saveChatHandoff({ ...s, view: viewRef.current });
  }, []);
  useEffect(() => {
    saveChatHandoff({ ...chat.current, hostId, view });
  }, [view, hostId]);

  const host = hosts.find((h) => h.id === hostId) ?? null;
  const unread = host ? peerUnread(host.id, host.messages) : 0;

  const dock = (
    <button
      type="button"
      className="btn btn-secondary btn-small"
      onClick={() => void closeChatWindow()}
      disabled={busy}
      title={busy ? "Wait for the answer, then dock" : "Move this back into the panel"}
      aria-label="Dock back into the panel"
    >
      <PanelLeftClose size={13} />
      <span>Dock</span>
    </button>
  );

  return (
    <div className="sa-chat-window">
      {!hosts.length ? (
        <p className="sa-empty" role={error ? "alert" : undefined}>
          {error ??
            (loaded ? "No PC joined. Join one in AI CLI Providers → Shared Agent." : "Loading…")}
        </p>
      ) : (
        <>
          <div className="sa-window-views" role="tablist" aria-label="Chat or messages">
            <button
              type="button"
              role="tab"
              aria-selected={view === "agent"}
              className={`sa-rail-item${view === "agent" ? " is-active" : ""}`}
              onClick={() => setView("agent")}
            >
              <Bot size={15} aria-hidden="true" />
              <span>Chat</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "messages"}
              className={`sa-rail-item${view === "messages" ? " is-active" : ""}`}
              onClick={() => setView("messages")}
              disabled={busy}
              title={busy ? "Wait for the answer first" : undefined}
            >
              <MessageCircle size={15} aria-hidden="true" />
              <span>Messages</span>
              {unread > 0 && view !== "messages" && (
                <span className="sa-unread-pill" aria-label={`${unread} new`}>
                  {unread > 99 ? "99+" : unread}
                </span>
              )}
            </button>
          </div>
          {/* Kept mounted while the messages show, so the agent conversation isn't lost. */}
          <div className="sa-chat-slot" hidden={view !== "agent"}>
            <SharedAgentChat
              hosts={hosts}
              hostId={hostId}
              onHostChange={setHostId}
              initial={initial}
              onSnapshot={onSnapshot}
              onBusyChange={setBusy}
              actions={() => dock}
              onConnect={(id) => void onConnect(id)}
              connecting={connecting}
            />
          </div>
          {view === "messages" && host && (
            <JoinedPeerMessages
              host={host}
              setHosts={setHosts}
              actions={
                <>
                  {hosts.length > 1 && (
                    <select
                      className="select-input"
                      aria-label="PC"
                      value={host.id}
                      onChange={(e) => setHostId(e.target.value)}
                    >
                      {hosts.map((h) => (
                        <option key={h.id} value={h.id}>
                          {h.name}
                        </option>
                      ))}
                    </select>
                  )}
                  {dock}
                </>
              }
            />
          )}
        </>
      )}
    </div>
  );
};
