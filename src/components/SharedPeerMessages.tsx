import { FC, KeyboardEvent, ReactNode, useEffect, useRef, useState } from "react";
import { MessageCircle, Send } from "lucide-react";
import { useAutoGrow } from "../hooks/useAutoGrow";
import {
  MAX_PEER_MESSAGE_CHARS,
  type JoinedHost,
  type PeerMessage,
} from "../core/sharedAgent/types";
import { refreshHostMessages, sendHostMessage } from "../services/sharedAgentService";
import { markPeerSeen } from "../services/sharedPeerSeen";

interface PeerMessagesProps {
  /** Oldest first. */
  messages: readonly PeerMessage[];
  /** Which side this PC is: its own messages show on the right. */
  me: PeerMessage["from"];
  /** The other person's PC, e.g. "DESKTOP-SURAJ". */
  otherName: string;
  /** Why nothing can be sent right now (removed, offline…); null = can send. */
  blocked?: string | null;
  /** Sends one message; resolves with an error to show, or null when it went. */
  onSend: (text: string) => Promise<string | null>;
  /** Shown under the title (e.g. the encryption code). */
  sub?: ReactNode;
  /** Extra header content on the right. */
  actions?: ReactNode;
}

const timeOf = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const today = new Date().toDateString() === d.toDateString();
  return today
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
};

/**
 * Messages between the people on two connected PCs: the host's owner and a
 * joined PC's owner. Not the AI agent: nothing here runs an agent or uses tokens.
 */
export const SharedPeerMessages: FC<PeerMessagesProps> = ({
  messages,
  me,
  otherName,
  blocked = null,
  onSend,
  sub,
  actions,
}) => {
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(inputRef, input);

  const lastId = messages[messages.length - 1]?.id;
  useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastId]);

  const canSend = !blocked && !sending;
  const send = async () => {
    const text = input.trim();
    if (!text || !canSend) return;
    setSending(true);
    setError(null);
    const err = await onSend(text);
    setSending(false);
    if (err) setError(err);
    else setInput("");
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  return (
    <section className="sa-chat sa-peer" aria-labelledby="sa-peer-title">
      <header className="sa-chat-head">
        <div className="sa-chat-who">
          <div className="sa-chat-title">
            <h4 id="sa-peer-title">{otherName}</h4>
            <span className="sa-badge">person to person</span>
          </div>
          <span className="sa-muted sa-chat-sub">
            {sub ?? "Messages with the person on this PC, not its AI agent. Uses no tokens."}
          </span>
        </div>
        {actions && <div className="sa-chat-tools">{actions}</div>}
      </header>

      <div className="sa-log" ref={logRef} role="log" aria-live="polite" aria-label="Messages">
        {messages.length === 0 && (
          <div className="sa-log-hint">
            <MessageCircle size={26} aria-hidden="true" />
            <p>
              {blocked ??
                `No messages yet. Write to the person on ${otherName}: ask for access, say hi, or let them know you're done.`}
            </p>
          </div>
        )}
        {messages.map((m) => {
          const mine = m.from === me;
          return (
            <div key={m.id} className={`sa-msg ${mine ? "sa-msg-you" : "sa-msg-peer"}`}>
              <small>
                {mine ? "You" : otherName}
                {m.at && <span className="sa-msg-time"> · {timeOf(m.at)}</span>}
              </small>
              <div className="sa-bubble">{m.text}</div>
            </div>
          );
        })}
      </div>

      {error && (
        <p className="error-text sa-peer-error" role="alert">
          {error}
        </p>
      )}
      <div className="sa-composer">
        <textarea
          ref={inputRef}
          className="text-input"
          aria-label={`Message to ${otherName}`}
          aria-describedby="sa-peer-hint"
          rows={1}
          value={input}
          maxLength={MAX_PEER_MESSAGE_CHARS}
          disabled={!!blocked}
          placeholder={blocked ? "Can't send right now" : `Write to ${otherName}…`}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={onKey}
        />
        <span id="sa-peer-hint" className="sr-only">
          Enter to send, Shift+Enter for a new line
        </span>
        <button
          type="button"
          className="btn btn-primary btn-small"
          onClick={() => void send()}
          disabled={!input.trim() || !canSend}
          title="Enter to send · Shift+Enter for a new line"
        >
          <Send size={12} />
          <span>{sending ? "Sending…" : "Send"}</span>
        </button>
      </div>
    </section>
  );
};

/** How often an open Messages view asks the host for new messages. */
const MESSAGES_POLL_MS = 4000;

interface JoinedPeerMessagesProps {
  host: JoinedHost;
  /** Takes the refreshed list of joined PCs after a send or a check. */
  setHosts: (hosts: JoinedHost[]) => void;
  /** False while hidden: no checks, and nothing counts as read. */
  visible?: boolean;
  actions?: ReactNode;
}

/**
 * Messages with the person on a joined PC: sends, asks the host for new ones
 * every few seconds while shown, and marks what is shown as read. Used by the
 * panel and by the popped-out window.
 */
export const JoinedPeerMessages: FC<JoinedPeerMessagesProps> = ({
  host,
  setHosts,
  visible = true,
  actions,
}) => {
  // Only the connected PC is asked for new messages (one PC is connected at a time).
  const pollId = visible && host.connected && host.active ? host.id : null;
  useEffect(() => {
    if (!pollId) return;
    let stop = false;
    const tick = async () => {
      const res = await refreshHostMessages(pollId);
      if (!stop && res.ok) setHosts(res.value);
    };
    void tick();
    const t = setInterval(() => void tick(), MESSAGES_POLL_MS);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [pollId, setHosts]);

  useEffect(() => {
    if (visible) markPeerSeen(host.id, host.messages);
  }, [visible, host.id, host.messages]);

  return (
    <SharedPeerMessages
      messages={host.messages ?? []}
      me="pc"
      otherName={host.name}
      blocked={
        !host.connected
          ? `${host.name} removed this PC. Join it again to write to its owner.`
          : !host.active
            ? `${host.name} is not connected. Connect to it to write to its owner.`
            : host.online === false
              ? `${host.name} is offline. You can write again once it's back.`
              : null
      }
      actions={actions}
      onSend={async (text) => {
        const res = await sendHostMessage(host.id, text);
        if (!res.ok) return res.error.message;
        setHosts(res.value);
        return null;
      }}
    />
  );
};
