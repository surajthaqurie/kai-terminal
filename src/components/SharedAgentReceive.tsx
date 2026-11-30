import { ClipboardEvent, FC, SubmitEvent, useEffect, useMemo, useState } from "react";
import {
  ClipboardPaste,
  ExternalLink,
  Link2,
  Lock,
  PictureInPicture2,
  Plus,
  SquareTerminal,
} from "lucide-react";
import { readInviteLink } from "../core/sharedAgent/invite";
import { readClipboardText } from "../services/clipboardService";
import { joinHost, leaveHost, setTerminalHost } from "../services/sharedAgentService";
import {
  closeChatWindow,
  isChatPoppedOut,
  loadChatHandoff,
  onChatPoppedOut,
  popOutChat,
  type ChatSnapshot,
} from "../services/sharedChatWindow";
import { isTauriAvailable } from "../services/ptyService";
import { useJoinedHosts } from "../hooks/useJoinedHosts";
import { SharedAgentChat } from "./SharedAgentChat";
import { MenuDivider, MenuItem } from "./SharedAgentMenu";
import { formatCost, hostStatusPill, tokenBreakdown, tokensUsed } from "./sharedAgentViewModel";
import type { JoinedHost } from "../core/sharedAgent/types";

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

/** "Use a shared agent": join a PC, then chat with its agent (here or in its own window). */
export const SharedAgentReceive: FC<ReceiveProps> = ({ active }) => {
  const { hosts, setHosts, loaded, error: loadError, refresh } = useJoinedHosts(active);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [link, setLink] = useState("");
  // Problems with the link show once it was pasted, left or submitted, not while it is typed.
  const [checked, setChecked] = useState(false);
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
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

  // Pick a PC to talk to once there is one, and drop one that was left.
  useEffect(() => {
    if (activeId && hosts.some((h) => h.id === activeId)) return;
    setActiveId(hosts.find((h) => h.connected)?.id ?? hosts[0]?.id ?? null);
  }, [hosts, activeId]);

  useEffect(
    () =>
      onChatPoppedOut((open) => {
        setPoppedOut(open);
        if (open) return;
        const back = loadChatHandoff();
        if (back?.hostId && hosts.some((h) => h.id === back.hostId)) setActiveId(back.hostId);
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
    setNotice(`Joined ${res.value.name}.`);
    setHosts((hs) => [...hs.filter((h) => h.id !== res.value.id), res.value]);
    if (!busy) setActiveId(res.value.id);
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

  const selectHost = (id: string) => {
    if (id === activeId || busy) return;
    setActiveId(id);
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
                  aria-label={`Chat with ${h.name}`}
                >
                  <span className={`sa-dot sa-dot-${pill.tone}`} aria-hidden="true" />
                  <span className="sa-host-main">
                    <span className="sa-host-name">
                      <strong>{h.name}</strong>
                      {h.terminal && (
                        <span className="sa-badge sa-badge-ok" title="The terminal uses this PC">
                          <SquareTerminal size={10} aria-hidden="true" /> terminal
                        </span>
                      )}
                    </span>
                    <span className="sa-muted">
                      {!h.connected
                        ? "removed you"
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
        <TerminalStatus hosts={hosts} onOff={() => void setTerminal(null)} busy={termBusy} />
      </aside>

      {poppedOut ? (
        <section className="sa-chat sa-chat-away" aria-label="Chat">
          <div className="sa-log-hint">
            <ExternalLink size={26} aria-hidden="true" />
            <p>The chat is open in its own window.</p>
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
          onMenuClose={() => setLeaving(null)}
          bar={
            host && (
              <div className="sa-chat-bar">
                <label
                  className="sa-chat-bar-term"
                  title={
                    host.connected
                      ? "While on, kai claude and kai opencode in any Kai Terminal tab use this PC's agents. Stays on until you switch it off."
                      : "This PC removed you. Join it again to use it in the terminal."
                  }
                >
                  <span className="sa-switch">
                    <input
                      type="checkbox"
                      role="switch"
                      aria-label={`Use ${host.name} in the terminal`}
                      checked={host.terminal}
                      disabled={!host.connected || termBusy}
                      onChange={(e) => void setTerminal(e.target.checked ? host.id : null)}
                    />
                    <span aria-hidden="true" />
                  </span>
                  Use in terminal
                </label>
                {host.safetyCode && (
                  <span
                    className="sa-safety"
                    title="End-to-end encrypted. This code should match the one on the host's Share screen."
                  >
                    <Lock size={11} aria-hidden="true" /> Encrypted · code{" "}
                    <code className="sa-code">{host.safetyCode}</code>
                  </span>
                )}
                <span className="sa-grow" />
                <span>Read-only on the host</span>
              </div>
            )
          }
          menuItems={(close) =>
            host && (
              <>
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
          actions={({ busy: chatBusy, snapshot: s }) =>
            isTauriAvailable() ? (
              <button
                type="button"
                className="btn btn-secondary btn-small"
                onClick={() => void popOutChat(s)}
                disabled={chatBusy}
                title={
                  chatBusy ? "Wait for the answer, then pop out" : "Open the chat in its own window"
                }
                aria-label="Pop out chat"
              >
                <PictureInPicture2 size={13} />
                <span>Pop out</span>
              </button>
            ) : null
          }
        />
      )}
    </div>
  );
};

/** Which PC the terminal uses right now, and a way to switch it off. */
const TerminalStatus: FC<{ hosts: JoinedHost[]; onOff: () => void; busy: boolean }> = ({
  hosts,
  onOff,
  busy,
}) => {
  const host = hosts.find((h) => h.terminal);
  if (!host) {
    return (
      <p className="sa-muted sa-term-hint">
        <SquareTerminal size={12} aria-hidden="true" />
        <span>
          Switch on <b>Use in terminal</b> for a PC and <code className="sa-code">kai claude</code>{" "}
          in any tab uses its agents.
        </span>
      </p>
    );
  }
  const agents = host.agents.filter((a) => a.available);
  return (
    <div className="sa-term-status" role="status" aria-label="Terminal uses a shared PC">
      <span className="sa-term-status-head">
        <span className="sa-dot sa-dot-ok sa-dot-live" aria-hidden="true" />
        <strong>Terminal uses {host.name}</strong>
        <button
          type="button"
          className="btn btn-secondary btn-small sa-ghost"
          onClick={onOff}
          disabled={busy}
        >
          Turn off
        </button>
      </span>
      <span className="sa-muted">
        {(agents.length ? agents.map((a) => `kai ${a.id}`) : ["kai claude", "kai opencode"]).map(
          (cmd, i) => (
            <span key={cmd}>
              {i > 0 ? " · " : ""}
              <code className="sa-code">{cmd}</code>
            </span>
          )
        )}{" "}
        in any tab · <code className="sa-code">/attach</code> sends a file
      </span>
    </div>
  );
};
