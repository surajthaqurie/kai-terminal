import { ClipboardEvent, FC, SubmitEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardPaste,
  ExternalLink,
  Link2,
  Bot,
  Lock,
  MessageCircle,
  PictureInPicture2,
  Pencil,
  Plus,
  SquareTerminal,
} from "lucide-react";
import { readInviteLink } from "../core/sharedAgent/invite";
import { readClipboardText } from "../services/clipboardService";
import {
  connectHost,
  joinHost,
  leaveHost,
  renameHost,
  setTerminalHost,
} from "../services/sharedAgentService";
import { usePeerUnread } from "../services/sharedPeerSeen";
import {
  closeChatWindow,
  emptyChatSnapshot,
  isChatPoppedOut,
  loadChatHandoff,
  onChatPoppedOut,
  popOutChat,
  type ChatSnapshot,
} from "../services/sharedChatWindow";
import { isTauriAvailable } from "../services/ptyService";
import { useJoinedHosts } from "../hooks/useJoinedHosts";
import { SharedAgentChat } from "./SharedAgentChat";
import { JoinedPeerMessages } from "./SharedPeerMessages";
import { MenuDivider, MenuItem } from "./SharedAgentMenu";
import { PcRenameField } from "./SharedAgentRename";
import { formatCost, hostStatusPill, tokenBreakdown, tokensUsed } from "./sharedAgentViewModel";

const IDLE_HINT =
  "Links work once and expire. The secret stays in the #fragment and is never logged.";

/** "192.168.1.20:8765" or "my-pc.example.com" for an origin. */
const addressOf = (origin: string): string => {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
};

interface ReceiveProps {
  /** True while this part of the panel is on screen: it loads and refreshes only then. */
  active: boolean;
}

/**
 * "Use a shared agent": join a PC, then chat with its agent (here or in its own
 * window), or write to the person on it.
 */
export const SharedAgentReceive: FC<ReceiveProps> = ({ active }) => {
  const { hosts, setHosts, loaded, error: loadError, refresh } = useJoinedHosts(active);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [link, setLink] = useState("");
  // Problems with the link show once it was pasted, left or submitted, not while it is typed.
  const [checked, setChecked] = useState(false);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** The joined PC whose name is being edited. */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [leaving, setLeaving] = useState<string | null>(null);
  // The "+ Join" box over the list of joined PCs.
  const [joinOpen, setJoinOpen] = useState(false);
  // A switch or Leave that failed: shown above the list, whether or not the Join box is open.
  const [railError, setRailError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [poppedOut, setPoppedOut] = useState(isChatPoppedOut);
  // Remounts the chat with the conversation the popped-out window hands back.
  const [restored, setRestored] = useState<{ key: number; snapshot: ChatSnapshot | null }>({
    key: 0,
    snapshot: null,
  });
  const reading = useMemo(() => (link.trim() ? readInviteLink(link) : null), [link]);
  // The AI agent, or messages with the person on that PC.
  const [view, setView] = useState<"agent" | "messages">("agent");
  const peerUnread = usePeerUnread();

  // Pick a PC to talk to once there is one (the connected one first), and drop one that was left.
  useEffect(() => {
    if (activeId && hosts.some((h) => h.id === activeId)) return;
    setActiveId(
      hosts.find((h) => h.active)?.id ?? hosts.find((h) => h.connected)?.id ?? hosts[0]?.id ?? null
    );
  }, [hosts, activeId]);

  useEffect(
    () =>
      onChatPoppedOut((open) => {
        setPoppedOut(open);
        if (open) return;
        const back = loadChatHandoff();
        if (back?.hostId && hosts.some((h) => h.id === back.hostId)) setActiveId(back.hostId);
        // Docked back on whatever the window showed: the agent chat or the messages.
        setView(back?.view ?? "agent");
        setRestored((r) => ({ key: r.key + 1, snapshot: back }));
      }),
    [hosts]
  );

  const onJoin = async (ev: SubmitEvent) => {
    ev.preventDefault();
    setNotice(null);
    setChecked(true);
    if (!reading?.ok || joining) return;
    setJoining(true);
    setJoinError(null);
    const res = await joinHost(reading.link);
    setJoining(false);
    if (!res.ok) {
      setJoinError(res.error.message);
      return;
    }
    setLink("");
    setChecked(false);
    const previous = hosts.find((h) => h.active && h.id !== res.value.id);
    setNotice(
      previous
        ? `Joined ${res.value.name}. ${previous.name} was disconnected: one PC is connected at a time.`
        : `Joined ${res.value.name}.`
    );
    // The PC that was connected is not any more (the service's next list says the same).
    setHosts((hs) => [
      ...hs
        .filter((h) => h.id !== res.value.id)
        .map((h) => (h.active ? { ...h, active: false, terminal: false, online: null } : h)),
      res.value,
    ]);
    setActiveId(res.value.id);
  };

  /** Keeps just the link from pasted text, so a whole message can be pasted. */
  const takePasted = (pasted: string) => {
    const text = pasted.trim();
    if (!text) return;
    const r = readInviteLink(text);
    setLink(r.ok ? r.link : text);
    setChecked(true);
    setJoinError(null);
    setNotice(null);
  };

  const onPasteLink = (ev: ClipboardEvent<HTMLInputElement>) => {
    const pasted = ev.clipboardData.getData("text");
    if (!pasted.trim()) return;
    ev.preventDefault();
    takePasted(pasted);
  };

  const pasteFromClipboard = async () => {
    try {
      takePasted(await readClipboardText());
    } catch {
      setChecked(true);
      setJoinError(
        "Kai could not read the clipboard. Paste the link into the box instead (Ctrl+V)."
      );
    }
  };

  const [connecting, setConnecting] = useState(false);
  /** Connects to a joined PC; the one that was connected is disconnected (it stays paired). */
  const connectTo = async (id: string) => {
    if (connecting) return;
    setConnecting(true);
    const res = await connectHost(id);
    setConnecting(false);
    if (!res.ok) {
      setRailError(res.error.message);
      return;
    }
    setRailError(null);
    setHosts(res.value);
    setActiveId(id);
  };

  const [termBusy, setTermBusy] = useState(false);
  /** "Use in terminal" on for this PC (null: off). Only one PC at a time. */
  const setTerminal = async (id: string | null) => {
    setTermBusy(true);
    const res = await setTerminalHost(id);
    setTermBusy(false);
    if (!res.ok) {
      setRailError(res.error.message);
      return;
    }
    setRailError(null);
    setHosts(res.value);
  };

  // The agent conversation as it stands, so either view can pop out with it.
  const chatSnap = useRef<ChatSnapshot | null>(null);
  /** Moves the agent chat and the messages into their own window, showing `v`. */
  const popOut = (v: "agent" | "messages", snapshot?: ChatSnapshot) => {
    const base = snapshot ?? chatSnap.current ?? emptyChatSnapshot(activeId);
    void popOutChat({ ...base, hostId: activeId, view: v });
  };
  const popOutButton = (v: "agent" | "messages", disabled = false) =>
    isTauriAvailable() ? (
      <button
        type="button"
        className="btn btn-secondary btn-small"
        onClick={() => popOut(v)}
        disabled={disabled}
        title={
          disabled
            ? "Wait for the answer, then pop out"
            : v === "agent"
              ? "Open the chat in its own window"
              : "Open the messages in their own window"
        }
        aria-label={v === "agent" ? "Pop out chat" : "Pop out messages"}
      >
        <PictureInPicture2 size={13} />
        <span>Pop out</span>
      </button>
    ) : null;

  const selectHost = (id: string) => {
    if (id === activeId || busy) return;
    setActiveId(id);
  };

  const onRename = async (id: string, name: string): Promise<boolean> => {
    const res = await renameHost(id, name);
    if (!res.ok) {
      setRailError(res.error.message);
      return false;
    }
    setRailError(null);
    setHosts(res.value);
    return true;
  };

  const onLeave = async (id: string) => {
    if (leaving !== id) {
      setLeaving(id);
      return;
    }
    setLeaving(null);
    const res = await leaveHost(id);
    if (!res.ok) {
      setRailError(res.error.message);
      return;
    }
    setRailError(null);
    setHosts((hs) => hs.filter((h) => h.id !== id));
    void refresh();
  };

  const sameHost =
    reading?.ok === true
      ? hosts.find((h) => h.connected && h.address === addressOf(reading.target.origin))
      : undefined;
  const linkProblem = checked && reading && !reading.ok ? reading.reason : null;

  const joinForm = (
    <form className="sa-join" onSubmit={(e) => void onJoin(e)}>
      <input
        type="text"
        className="text-input sa-mono"
        aria-label="Invite link"
        placeholder="Paste invite link…"
        title="e.g. http://192.168.1.20:8765/join#…"
        value={link}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={linkProblem !== null}
        onChange={(e) => {
          setLink(e.target.value);
          setJoinError(null);
          setNotice(null);
        }}
        onPaste={onPasteLink}
        onBlur={() => {
          if (link.trim()) setChecked(true);
        }}
      />
      {!link.trim() && (
        <button
          type="button"
          className="btn btn-secondary btn-small"
          onClick={() => void pasteFromClipboard()}
          title="Paste the invite link from the clipboard"
        >
          <ClipboardPaste size={13} aria-hidden="true" />
          <span>Paste</span>
        </button>
      )}
      <button
        type="submit"
        className="btn btn-primary btn-small"
        disabled={!link.trim() || joining}
      >
        {joining ? "Joining…" : sameHost ? "Join again" : "Join"}
      </button>
    </form>
  );

  const joinMessage =
    joinError || linkProblem ? (
      <p className="error-text sa-join-msg" role="alert">
        {joinError ?? linkProblem}
      </p>
    ) : notice ? (
      <p className="sa-muted sa-join-msg" role="status">
        {notice}
      </p>
    ) : reading?.ok ? (
      <p className="sa-muted sa-join-msg sa-link-ok" role="status">
        {sameHost
          ? `You already joined ${sameHost.name}. Joining again pairs this PC with it anew.`
          : `Invite for ${addressOf(reading.target.origin)} (${reading.target.tunnel ? "internet" : "same network"}). Press Join.`}
      </p>
    ) : (
      <p className="sa-muted sa-join-msg">{IDLE_HINT}</p>
    );
  // Joining another PC disconnects the connected one: say so before Join is pressed.
  const connectedNow = hosts.find((h) => h.active);
  const swapNote =
    connectedNow && connectedNow.id !== sameHost?.id ? (
      <p className="sa-join-msg sa-join-swap" role="note">
        One PC is connected at a time: joining disconnects <b>{connectedNow.name}</b>.
      </p>
    ) : null;

  if (loaded && loadError && !hosts.length) {
    return (
      <div className="sa-receive-error">
        <p className="sa-empty" role="alert">
          {loadError}
        </p>
      </div>
    );
  }

  // Nothing joined yet: only the way to join. Chat appears once a PC is joined.
  if (!hosts.length) {
    return (
      <div className="sa-join-only">
        <div className="sa-join-card">
          <span className="sa-join-icon" aria-hidden="true">
            <Link2 size={20} />
          </span>
          <h4 id="sa-join-title">Join a shared agent</h4>
          <p className="sa-muted">
            {loaded
              ? "Paste the invite link from the other PC. Pasting the whole message it came in is fine."
              : "Loading…"}
          </p>
          {joinForm}
          {joinMessage}
          <div className="sa-join-how">
            <span>
              <b>Where’s the link?</b> On the other PC: Shared Agent → Share my agent → Invite.
            </span>
            <span>
              <b>After joining</b> you can chat here, or use its agent from{" "}
              <code className="sa-code">kai claude</code> in any tab.
            </span>
          </div>
        </div>
      </div>
    );
  }

  const host = hosts.find((h) => h.id === activeId) ?? null;
  const hostUnread = host ? peerUnread(host.id, host.messages) : 0;

  return (
    <div className="sa-receive">
      {/* Every PC already joined, with the tokens used through it, and a box to join another */}
      <aside className="sa-rail" aria-labelledby="sa-join-title">
        <div className="sa-rail-head">
          <h4 id="sa-join-title">Joined PCs</h4>
          <span className="sa-badge">{hosts.length}</span>
          <span className="sa-grow" />
          <button
            type="button"
            className={`btn btn-secondary btn-small${joinOpen ? " is-on" : ""}`}
            aria-expanded={joinOpen}
            aria-controls="sa-join-pop"
            title="Join another PC with an invite link"
            onClick={() => setJoinOpen((o) => !o)}
          >
            <Plus size={13} aria-hidden="true" />
            <span>Join</span>
          </button>
        </div>
        {joinOpen && (
          <div className="sa-join-pop" id="sa-join-pop">
            {joinForm}
            {joinMessage}
            {swapNote}
          </div>
        )}
        {railError && (
          <p className="error-text sa-rail-msg" role="alert">
            {railError}
          </p>
        )}
        <ul className="sa-hosts" aria-label="Joined PCs">
          {hosts.map((h) => {
            const pill = hostStatusPill(h);
            const unread = peerUnread(h.id, h.messages);
            return (
              <li
                key={h.id}
                className={`sa-host${h.id === activeId ? " is-active" : ""}${h.connected ? "" : " is-gone"}`}
              >
                <button
                  type="button"
                  className="sa-host-select"
                  onClick={() => selectHost(h.id)}
                  aria-pressed={h.id === activeId}
                  aria-label={`Chat with ${h.name}${unread ? `, ${unread} new message${unread === 1 ? "" : "s"}` : ""}`}
                >
                  <span className={`sa-dot sa-dot-${pill.tone}`} aria-hidden="true" />
                  <span className="sa-host-main">
                    <span className="sa-host-name">
                      <strong>{h.name}</strong>
                      {unread > 0 && (
                        <span
                          className="sa-unread-pill"
                          title={`${unread} new message${unread === 1 ? "" : "s"} from ${h.name}`}
                        >
                          {unread > 99 ? "99+" : unread}
                        </span>
                      )}
                    </span>
                    <span className="sa-muted">
                      {!h.connected
                        ? "removed you"
                        : !h.active
                          ? "not connected · "
                          : `${h.internet ? "internet" : h.address}${pill.tone === "ok" ? "" : ` · ${pill.label.toLowerCase()}`} · `}
                      {h.connected && (
                        <span className="sa-tokens" title={tokenBreakdown(h.usage)}>
                          <b>{tokensUsed(h.usage)}</b> tokens
                        </span>
                      )}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {/* What to show for the selected PC: its AI agent, or the person on it. */}
        {host && (
          <div className="sa-rail-foot" role="tablist" aria-label={`Talk to ${host.name}`}>
            <span className="sa-rail-foot-title">
              Talk to <b>{host.name}</b>
            </span>
            <button
              type="button"
              role="tab"
              aria-selected={view === "agent"}
              className={`sa-rail-item${view === "agent" ? " is-active" : ""}`}
              onClick={() => setView("agent")}
            >
              <Bot size={15} aria-hidden="true" />
              <span className="sa-rail-item-main">
                <span>Chat</span>
                <span className="sa-muted">with its AI agent</span>
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "messages"}
              className={`sa-rail-item${view === "messages" ? " is-active" : ""}`}
              onClick={() => setView("messages")}
            >
              <MessageCircle size={15} aria-hidden="true" />
              <span className="sa-rail-item-main">
                <span>Messages</span>
                <span className="sa-muted">with the person on it</span>
              </span>
              {hostUnread > 0 && view !== "messages" && (
                <span className="sa-unread-pill" aria-label={`${hostUnread} new`}>
                  {hostUnread > 99 ? "99+" : hostUnread}
                </span>
              )}
            </button>
            <label
              className={`sa-rail-item sa-rail-term${host.terminal ? " is-active" : ""}`}
              title={
                !host.connected
                  ? "This PC removed you. Join it again to use it in the terminal."
                  : !host.active
                    ? `Connect to ${host.name} first. One PC is connected at a time.`
                    : !host.terminalAllowed
                      ? `${host.name} doesn't let this PC use its agents from the terminal.`
                      : "While on, kai claude and kai opencode in any Kai Terminal tab use this PC's agents. Stays on until you switch it off."
              }
            >
              <SquareTerminal size={15} aria-hidden="true" />
              <span className="sa-rail-item-main">
                <span>Use in terminal</span>
                <span className="sa-muted">
                  {!host.active
                    ? "connect to it first"
                    : host.terminalAllowed
                      ? "kai claude / kai opencode"
                      : "not allowed by its owner"}
                </span>
              </span>
              <span className="sa-switch">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={`Use ${host.name} in the terminal`}
                  checked={host.terminal}
                  disabled={
                    termBusy ||
                    (!host.terminal && (!host.active || !host.connected || !host.terminalAllowed))
                  }
                  onChange={(e) => void setTerminal(e.target.checked ? host.id : null)}
                />
                <span aria-hidden="true" />
              </span>
            </label>
          </div>
        )}
      </aside>

      <div className="sa-chat-col">
        {/* Kept mounted while the messages show, so the agent conversation isn't lost. */}
        <div className="sa-chat-slot" hidden={view !== "agent" && !!host && !poppedOut}>
          {poppedOut ? (
            <section className="sa-chat sa-chat-away" aria-label="Chat">
              <div className="sa-log-hint">
                <ExternalLink size={26} aria-hidden="true" />
                <p>Chat and messages are open in their own window.</p>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => void closeChatWindow()}
                >
                  Bring it back here
                </button>
              </div>
            </section>
          ) : (
            <SharedAgentChat
              key={restored.key}
              hosts={hosts}
              hostId={activeId}
              initial={restored.snapshot}
              onBusyChange={setBusy}
              onSnapshot={(s) => {
                chatSnap.current = s;
              }}
              onMenuClose={() => setLeaving(null)}
              onConnect={(id) => void connectTo(id)}
              connecting={connecting}
              bar={
                host?.safetyCode ? (
                  <div className="sa-chat-bar">
                    <span
                      className="sa-safety"
                      title="End-to-end encrypted. This code should match the one on the host's Share screen."
                    >
                      <Lock size={11} aria-hidden="true" /> Encrypted · code{" "}
                      <code className="sa-code">{host.safetyCode}</code>
                    </span>
                    <span className="sa-grow" />
                    <span>Read-only on the host</span>
                  </div>
                ) : undefined
              }
              title={
                host && renaming === host.id ? (
                  <PcRenameField
                    name={host.name}
                    original={host.hostName}
                    onSave={(name) => onRename(host.id, name)}
                    onDone={() => setRenaming(null)}
                  />
                ) : undefined
              }
              menuItems={(close) =>
                host && (
                  <>
                    <MenuItem
                      title="Give this PC a name that is easy to remember. Only this PC sees it."
                      onClick={() => {
                        close();
                        setRenaming(host.id);
                      }}
                    >
                      <Pencil size={13} aria-hidden="true" />
                      Rename…
                    </MenuItem>
                    <MenuDivider />
                    <span className="sa-menu-info" title={tokenBreakdown(host.usage)}>
                      Usage: {tokensUsed(host.usage)} tokens · {formatCost(host.usage.costUsd)}
                    </span>
                    <MenuDivider />
                    <MenuItem
                      danger
                      ariaLabel={`${leaving === host.id ? "Confirm leaving" : "Leave"} ${host.name}`}
                      onClick={() => {
                        if (leaving === host.id) close();
                        void onLeave(host.id);
                      }}
                    >
                      {leaving === host.id ? "Confirm leave" : `Leave ${host.name}…`}
                    </MenuItem>
                  </>
                )
              }
              actions={({ busy: chatBusy }) => popOutButton("agent", chatBusy)}
            />
          )}
        </div>
        {view === "messages" && host && !poppedOut && (
          <JoinedPeerMessages
            host={host}
            setHosts={setHosts}
            visible={active}
            actions={
              <>
                {host.connected && !host.active && (
                  <button
                    type="button"
                    className="btn btn-primary btn-small"
                    onClick={() => void connectTo(host.id)}
                    disabled={connecting}
                    title={`Connect to ${host.name}. The PC that is connected now is disconnected.`}
                  >
                    <Link2 size={13} aria-hidden="true" />
                    <span>{connecting ? "Connecting…" : "Connect"}</span>
                  </button>
                )}
                {popOutButton("messages", busy)}
              </>
            }
          />
        )}
      </div>
    </div>
  );
};
