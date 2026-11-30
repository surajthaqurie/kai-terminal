import { FC, ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  CircleAlert,
  CircleCheck,
  Copy,
  Globe,
  Lock,
  Play,
  Share2,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  INVITE_MINUTES,
  MAX_SHARE_PORT,
  describeAsk,
  MIN_SHARE_PORT,
  parseSharePort,
  totalTokens,
  type FirewallStatus,
  type InviteMinutes,
  type ShareDevice,
  type ShareAddress,
  type ShareStatus,
} from "../core/sharedAgent/types";
import {
  allowFirewall,
  cancelInvite,
  checkPort,
  createInvite,
  decideRequest,
  disconnectDevice,
  getFirewallStatus,
  getShareStatus,
  onSharedAgentEvent,
  peekShareStatus,
  removeDevice,
  sendDeviceMessage,
  setAgentModel,
  setAgentShared,
  setPublicUrl,
  setSharing,
  stopHostRun,
  type SharedResult,
} from "../services/sharedAgentService";
import { parsePublicUrl } from "../core/sharedAgent/invite";
import {
  formatAgo,
  formatCompact,
  formatCost,
  formatCountdown,
  initials,
  tokenBreakdown,
  tokensUsed,
} from "./sharedAgentViewModel";
import { DevicePermissions, DeviceUsage } from "./SharedAgentDevice";
import { SharedPeerMessages } from "./SharedPeerMessages";
import {
  markDeviceSeen,
  observeShareDevices,
  totalUnread,
  useUnreadByDevice,
} from "../services/sharedAgentUnread";
import { MenuDivider, MenuItem, SharedAgentMenu } from "./SharedAgentMenu";
import { SharedAgentProviders } from "./SharedAgentProviders";

type DetailPanel = "usage" | "permissions" | "messages";
type DeviceFilter = "all" | "active" | "disconnected";
type ShareTab = "invite" | "agents" | "pcs" | "network";

const MINUTE_LABELS: Record<InviteMinutes, string> = {
  5: "5 minutes",
  15: "15 minutes",
  60: "1 hour",
  0: "Until I turn it off",
};

interface ShownInvite {
  id: string;
  link: string;
  internetLink?: string;
  /** null = no time limit: valid until used, cancelled or sharing stops. */
  expiresAt: number | null;
  totalSeconds: number | null;
}

/** What the port box last learned: checked, being checked, or a message after stopping. */
type PortNote = { tone: "ok" | "bad" | "muted"; text: string } | null;

interface ShareProps {
  active: boolean;
}

const deviceTone = (d: ShareDevice) =>
  d.state === "connected"
    ? { label: "Connected", tone: "ok" }
    : d.state === "offline"
      ? { label: "Offline", tone: "warn" }
      : { label: "Disconnected", tone: "bad" };

/** One-click copy with a short "copied" tick. */
const useCopy = () => {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied((c) => (c === key ? null : c)), 1500);
    } catch {
      // The text stays selectable.
    }
  };
  return { copied, copy, reset: () => setCopied(null) };
};

/**
 * "Share my agent": turn sharing on, then one status line and four tabs (Invite,
 * Agents, Connected PCs, Network) so only one part shows at a time.
 */
export const SharedAgentShare: FC<ShareProps> = ({ active }) => {
  const [share, setShare] = useState<ShareStatus | null>(peekShareStatus);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [minutes, setMinutes] = useState<InviteMinutes>(15);
  const [invite, setInvite] = useState<ShownInvite | null>(null);
  const [tunnelInput, setTunnelInput] = useState("");
  const [tab, setTab] = useState<ShareTab>("invite");
  const [now, setNow] = useState(() => Date.now());
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ id: string; panel: DetailPanel } | null>(null);
  const [filter, setFilter] = useState<DeviceFilter>("all");
  const [portText, setPortText] = useState("");
  const [portNote, setPortNote] = useState<PortNote>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { copied, copy, reset: resetCopied } = useCopy();
  const firewall = useFirewall(share?.enabled ? (share.listening?.port ?? null) : null);

  const apply = useCallback((res: SharedResult<ShareStatus>): boolean => {
    if (!res.ok) {
      setError(res.error.message);
      return false;
    }
    setError(null);
    setShare(res.value);
    return true;
  }, []);

  const refresh = useCallback(async () => {
    apply(await getShareStatus());
  }, [apply]);

  useEffect(() => {
    if (active) void getShareStatus(true).then(apply);
  }, [active, apply]);

  // Refetch when the service says something changed; coalesced so a burst is one request.
  useEffect(() => {
    let off = () => {};
    let cancelled = false;
    void onSharedAgentEvent((e) => {
      if (e.event !== "share") return;
      if (refreshTimer.current) return;
      refreshTimer.current = setTimeout(() => {
        refreshTimer.current = null;
        void refresh();
      }, 150);
    }).then((unlisten) => {
      if (cancelled) unlisten();
      else off = unlisten;
    });
    return () => {
      cancelled = true;
      off();
      if (refreshTimer.current) clearTimeout(refreshTimer.current);
    };
  }, [refresh]);

  // "Last seen" and invite countdowns move on their own.
  useEffect(() => {
    if (!active || !share?.enabled) return;
    const t = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, 10_000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearInterval(t);
      clearInterval(tick);
    };
  }, [active, share?.enabled, refresh]);

  // New messages: every status this view gets is fed to the unread counts, and the
  // PC whose drawer is open (while the person is looking) has its messages read.
  const unreadBy = useUnreadByDevice();
  const unreadTotal = totalUnread(unreadBy);
  useEffect(() => {
    if (share) observeShareDevices(share.devices);
  }, [share]);
  const openId = active && tab === "pcs" ? (detail?.id ?? null) : null;
  useEffect(() => {
    if (openId && unreadBy[openId]) markDeviceSeen(openId);
  }, [openId, unreadBy]);
  // Opened while PCs have sent something new: go straight to them.
  const unreadRef = useRef(unreadTotal);
  unreadRef.current = unreadTotal;
  useEffect(() => {
    if (active && unreadRef.current > 0) setTab("pcs");
  }, [active]);

  // A PC that was removed takes its open Usage / Agent settings panel with it.
  useEffect(() => {
    if (detail && share && !share.devices.some((d) => d.id === detail.id)) setDetail(null);
  }, [share, detail]);

  // An invite that is gone from the host's list was used, cancelled or expired.
  useEffect(() => {
    if (invite && share && !share.invites.some((i) => i.id === invite.id)) setInvite(null);
  }, [share, invite]);

  // The port box follows the saved port until the person types in it.
  const savedPort = share?.port;
  useEffect(() => {
    if (savedPort !== undefined) setPortText((t) => (t === "" ? String(savedPort) : t));
  }, [savedPort]);

  const runPortCheck = async (port: number): Promise<boolean> => {
    setPortNote({ tone: "muted", text: `Checking port ${port}…` });
    const res = await checkPort(port);
    if (!res.ok) {
      setPortNote({ tone: "bad", text: res.error.message });
      return false;
    }
    setPortNote({ tone: res.value.available ? "ok" : "bad", text: res.value.message });
    return res.value.available;
  };

  const start = async () => {
    const port = parseSharePort(portText);
    if (port === null) return;
    setBusy(true);
    // Check first, so a taken port is explained before anything starts.
    if (await runPortCheck(port)) {
      if (apply(await setSharing(true, port))) setPortNote(null);
    }
    setBusy(false);
  };

  const stop = async () => {
    const port = share?.listening?.port ?? null;
    setBusy(true);
    setInvite(null);
    const okay = apply(await setSharing(false));
    if (okay && port !== null) {
      // Confirm the port really is free again for other programs.
      const res = await checkPort(port);
      setPortNote(
        res.ok && res.value.available
          ? { tone: "ok", text: `Sharing stopped. Port ${port} was released.` }
          : { tone: "bad", text: `Sharing stopped, but port ${port} is still in use.` }
      );
    }
    setBusy(false);
  };

  const makeInvite = async () => {
    setBusy(true);
    const res = await createInvite(minutes);
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setError(null);
    setShare(res.value.share);
    resetCopied();
    setNow(Date.now());
    setInvite({
      id: res.value.invite.id,
      link: res.value.invite.link,
      internetLink: res.value.invite.internetLink,
      expiresAt:
        res.value.invite.expiresInSeconds === null
          ? null
          : Date.now() + res.value.invite.expiresInSeconds * 1000,
      totalSeconds: res.value.invite.expiresInSeconds,
    });
  };

  const saveTunnel = async () => {
    setBusy(true);
    const okay = apply(await setPublicUrl(tunnelInput.trim()));
    setBusy(false);
    if (okay) setTunnelInput("");
  };

  const removeTunnel = async () => {
    setBusy(true);
    // Links already shown may name the old address; hide them.
    setInvite((i) => (i ? { ...i, internetLink: undefined } : i));
    apply(await setPublicUrl(null));
    setBusy(false);
  };

  const run = async (fn: () => Promise<SharedResult<ShareStatus>>) => {
    apply(await fn());
  };

  const removeAllDisconnected = async () => {
    const gone = share?.devices.filter((d) => d.state === "disconnected") ?? [];
    setBusy(true);
    for (const d of gone) {
      if (!apply(await removeDevice(d.id))) break;
    }
    setBusy(false);
  };

  const openDetail = (id: string, panel: DetailPanel) => setDetail({ id, panel });

  if (!share) {
    return (
      <div className="sa-share">
        <p className={error ? "sa-empty" : "sa-muted"} role={error ? "alert" : undefined}>
          {error ?? "Loading…"}
        </p>
      </div>
    );
  }

  const on = share.enabled;
  const errorLine = error && (
    <p className="error-text sa-line sa-share-error" role="alert">
      {error}
    </p>
  );
  const portValue = parseSharePort(portText);
  const portInvalid = portText.trim() !== "" && portValue === null;
  const portNoteLine = (portInvalid || portNote) && (
    <span
      id="sa-port-note"
      className={`sa-port-note sa-port-note-${portInvalid ? "bad" : portNote!.tone}`}
      role={portInvalid || portNote?.tone === "bad" ? "alert" : "status"}
    >
      {portInvalid || portNote?.tone === "bad" ? (
        <CircleAlert size={13} aria-hidden="true" />
      ) : portNote?.tone === "ok" ? (
        <CircleCheck size={13} aria-hidden="true" />
      ) : null}
      {portInvalid
        ? `Use a port number from ${MIN_SHARE_PORT} to ${MAX_SHARE_PORT}.`
        : portNote!.text}
    </span>
  );

  // Off: one card with the port and Start sharing. Nothing else until it is on.
  if (!on) {
    return (
      <div className="sa-share is-off">
        {errorLine}
        <section className="sa-off-card" aria-labelledby="sa-sharing-title">
          <span className="sa-off-icon" aria-hidden="true">
            <Share2 size={20} />
          </span>
          <h4 id="sa-sharing-title">Share your agents</h4>
          <p className="sa-muted">
            Let PCs on your network chat with your agents on this PC. Turns off when Kai restarts.
          </p>
          <div className="sa-off-start">
            <label
              htmlFor="sa-port"
              className="sa-field-label"
              title="Other PCs connect to this port. Kai checks it is free before it starts, and releases it when you stop."
            >
              Port
            </label>
            <input
              id="sa-port"
              className="text-input sa-mono sa-port-input"
              inputMode="numeric"
              aria-invalid={portInvalid}
              aria-describedby="sa-port-note"
              value={portText}
              disabled={busy}
              onChange={(e) => {
                setPortText(e.target.value.replace(/[^0-9]/g, "").slice(0, 5));
                setPortNote(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && portValue !== null && !busy) void start();
              }}
            />
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void start()}
              disabled={busy || portValue === null}
            >
              <Play size={13} aria-hidden="true" />
              Start sharing
            </button>
          </div>
          {portNoteLine}
          <div className="sa-off-foot">
            <span>
              <Lock size={12} aria-hidden="true" />
              Read-only: PCs chat in an empty folder, with no access to your files, commands or MCP
              tools.
            </span>
            <span>
              <ShieldCheck size={12} aria-hidden="true" />
              End-to-end encrypted, with a safety code to compare.
            </span>
          </div>
        </section>
      </div>
    );
  }

  const tunnelText = tunnelInput.trim();
  const tunnelInvalid = tunnelText !== "" && parsePublicUrl(tunnelText) === null;
  const addresses = addressesOf(share);
  const primary = addresses[0];
  const sharePort = share.listening?.port ?? share.port;
  const noAddress = share.listening !== null && share.listening.urls.length === 0;
  const connectedCount = share.devices.filter((d) => d.state === "connected").length;
  const activeCount = share.devices.filter((d) => d.state !== "disconnected").length;
  const disconnectedCount = share.devices.length - activeCount;
  const sharedAgents = share.agents.filter((a) => a.available && a.enabled).length;
  const allTokens = share.devices.reduce((n, d) => n + totalTokens(d.usage), 0);
  const maxTokens = Math.max(1, ...share.devices.map((d) => totalTokens(d.usage)));
  const shownDevices = share.devices.filter((d) =>
    filter === "all"
      ? true
      : filter === "active"
        ? d.state !== "disconnected"
        : d.state === "disconnected"
  );
  const inviteLeft = invite?.expiresAt != null ? (invite.expiresAt - now) / 1000 : 0;
  const netWarnings = (firewall.blocked ? 1 : 0) + (noAddress ? 1 : 0);
  const detailDevice = detail ? share.devices.find((d) => d.id === detail.id) : undefined;
  // Open access requests, oldest first, from PCs that may still connect.
  const asks = share.devices
    .filter((d) => d.state !== "disconnected")
    .flatMap((d) =>
      (d.requests ?? []).filter((r) => r.status === "pending").map((r) => ({ device: d, req: r }))
    )
    .sort((a, b) => a.req.createdAt.localeCompare(b.req.createdAt));
  const askCount = asks.length;

  const tabs: { id: ShareTab; label: string; extra?: ReactNode }[] = [
    { id: "invite", label: "Invite" },
    { id: "agents", label: "Agents", extra: <span className="sa-count">{sharedAgents}</span> },
    {
      id: "pcs",
      label: "Connected PCs",
      extra: (
        <>
          <span className="sa-count">{share.devices.length}</span>
          {askCount > 0 && (
            <span
              className="sa-count is-warn"
              title={`${askCount} request${askCount === 1 ? "" : "s"} for access`}
            >
              {askCount} ask{askCount === 1 ? "" : "s"}
            </span>
          )}
          {share.runs.length > 0 && (
            <span className="sa-dot sa-dot-ok sa-dot-live" title="An agent is running" />
          )}
          {unreadTotal > 0 && (
            <span
              className="sa-unread-dot"
              role="status"
              aria-label={`${unreadTotal} new message${unreadTotal === 1 ? "" : "s"}`}
              title={`${unreadTotal} new message${unreadTotal === 1 ? "" : "s"}`}
            />
          )}
        </>
      ),
    },
    {
      id: "network",
      label: "Network",
      extra:
        netWarnings > 0 ? (
          <span className="sa-count is-warn" title="Something here needs a look">
            {netWarnings}
          </span>
        ) : undefined,
    },
  ];

  return (
    <div className="sa-share is-on">
      {errorLine}

      {/* One status line: state, the address, a glance at use, and Stop. */}
      <section className="sa-status" aria-labelledby="sa-sharing-title">
        <span className="sa-dot sa-dot-ok sa-dot-live" aria-hidden="true" />
        <div className="sa-status-who">
          <h4 id="sa-sharing-title">
            Sharing is on <span className="sa-badge sa-badge-ok">Live</span>
          </h4>
          <span className="sa-muted">
            {share.publicUrl ? "Same network + internet" : "Same network only"}
            {share.safetyCode && (
              <span title="Every chat is end-to-end encrypted. A joined PC shows this same code: compare them to be sure no one is in between.">
                {" "}
                · safety code <code className="sa-code">{share.safetyCode}</code>
              </span>
            )}
          </span>
        </div>
        {primary && (
          <span className="sa-status-addr" title="This PC's address on your network">
            <code>{hostOf(primary.url)}</code>
            <button
              type="button"
              className="sa-addr-copy"
              aria-label={`Copy ${primary.url}`}
              title="Copy"
              onClick={() => void copy("status", primary.url)}
            >
              {copied === "status" ? <Check size={12} /> : <Copy size={12} />}
            </button>
          </span>
        )}
        <div className="sa-status-stats">
          <div>
            <b>{connectedCount}</b>
            <span>connected</span>
          </div>
          <div>
            <b>{share.runs.length}</b>
            <span>running</span>
          </div>
          <div title={`${allTokens.toLocaleString("en-US")} tokens`}>
            <b>{formatCompact(allTokens)}</b>
            <span>tokens</span>
          </div>
        </div>
        <button
          type="button"
          className="btn btn-secondary sa-danger"
          onClick={() => void stop()}
          disabled={busy}
          title="Stop sharing. The port is released at once."
        >
          <Square size={12} aria-hidden="true" />
          Stop sharing
        </button>
      </section>

      {noAddress && (
        <p className="sa-notice sa-notice-warn" role="alert">
          Connect to a network, then turn sharing off and on again so invite links can name this PC.
        </p>
      )}

      <div className="sa-subtabs" role="tablist" aria-label="Sharing">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`sa-tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`sa-pane-${t.id}`}
            className={tab === t.id ? "active" : ""}
            onClick={() => setTab(t.id)}
          >
            {t.label}
            {t.extra}
          </button>
        ))}
      </div>

      {/* Every pane stays mounted, so an invite or a half-typed address survives a tab switch. */}
      <div
        className="sa-pane"
        role="tabpanel"
        id="sa-pane-invite"
        aria-labelledby="sa-tab-invite"
        hidden={tab !== "invite"}
      >
        <div className="sa-pane-inner">
          <section className="sa-card sa-invite-gen" aria-labelledby="sa-invite-title">
            <div className="sa-grow">
              <h4 id="sa-invite-title">Invite a PC</h4>
              <p className="sa-muted">
                Each link works once. Send it to the other PC, which pastes it under “Use a shared
                agent”.
              </p>
            </div>
            <select
              id="sa-expiry"
              className="select-input sa-expiry-select"
              aria-label="Invite expires after"
              value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value) as InviteMinutes)}
            >
              {INVITE_MINUTES.map((m) => (
                <option key={m} value={m}>
                  {MINUTE_LABELS[m]}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void makeInvite()}
              disabled={busy}
            >
              Generate link
            </button>
          </section>

          {invite && (
            <section className="sa-card sa-invite-out" aria-label="Your invite">
              <div className="sa-row">
                <span className="sa-label">Your invite</span>
                <span className="sa-muted">
                  {invite.expiresAt === null
                    ? "no time limit"
                    : `expires in ${formatCountdown(inviteLeft)}`}
                </span>
              </div>
              {(
                [
                  ["lan", invite.link, "LAN"],
                  ...(invite.internetLink
                    ? [["internet", invite.internetLink, "WEB"] as const]
                    : []),
                ] as const
              ).map(([kind, text, tag]) => (
                <div key={kind} className="sa-link-line">
                  <span className={`sa-badge ${kind === "internet" ? "sa-badge-accent" : ""}`}>
                    {tag}
                  </span>
                  <code
                    className="sa-invite-link"
                    aria-label={kind === "lan" ? "Invite link" : "Internet invite link"}
                  >
                    {text}
                  </code>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    aria-label={kind === "internet" ? "Copy internet link" : "Copy invite link"}
                    onClick={() => void copy(kind, text)}
                  >
                    {copied === kind ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copied === kind ? "Copied" : "Copy"}</span>
                  </button>
                </div>
              ))}
              {invite.totalSeconds !== null && (
                <div className="sa-countdown" aria-hidden="true">
                  <i
                    style={{
                      width: `${Math.max(0, Math.min(1, inviteLeft / invite.totalSeconds)) * 100}%`,
                    }}
                  />
                </div>
              )}
              <div className="sa-row">
                <span className="sa-muted">
                  {invite.expiresAt === null
                    ? "Shown once · works once · valid until you cancel it or stop sharing"
                    : "Shown once · works once"}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-small sa-ghost sa-danger"
                  onClick={() => void run(() => cancelInvite(invite.id))}
                >
                  Cancel invite
                </button>
              </div>
            </section>
          )}

          <ol className="sa-steps" aria-label="How to invite a PC">
            <li className="sa-card">
              <em>1</em>
              <b>Generate</b>
              <span className="sa-muted">Pick how long the link lasts.</span>
            </li>
            <li className="sa-card">
              <em>2</em>
              <b>Send</b>
              <span className="sa-muted">Chat, email: anything works.</span>
            </li>
            <li className="sa-card">
              <em>3</em>
              <b>Compare</b>
              <span className="sa-muted">The safety codes on both PCs should match.</span>
            </li>
          </ol>
        </div>
      </div>

      <div
        className="sa-pane"
        role="tabpanel"
        id="sa-pane-agents"
        aria-labelledby="sa-tab-agents"
        hidden={tab !== "agents"}
      >
        <div className="sa-pane-inner">
          <SharedAgentProviders
            share={share}
            onToggle={(id, enabled) => void run(() => setAgentShared(id, enabled))}
            onModel={(id, model) => void run(() => setAgentModel(id, model))}
          />
        </div>
      </div>

      <div
        className="sa-pane"
        role="tabpanel"
        id="sa-pane-pcs"
        aria-labelledby="sa-tab-pcs"
        hidden={tab !== "pcs"}
      >
        <section className="sa-devices" aria-label="Connected PCs">
          {share.devices.length > 0 && (
            <div className="sa-toolbar">
              <div className="sa-filter" role="group" aria-label="Show PCs">
                {(
                  [
                    ["all", "All", share.devices.length],
                    ["active", "Active", activeCount],
                    ["disconnected", "Disconnected", disconnectedCount],
                  ] as const
                ).map(([f, label, n]) => (
                  <button
                    key={f}
                    type="button"
                    aria-pressed={filter === f}
                    className={filter === f ? "active" : ""}
                    onClick={() => setFilter(f)}
                  >
                    {label} <span className="sa-filter-n">{n}</span>
                  </button>
                ))}
              </div>
              <span className="sa-grow" />
              {disconnectedCount > 0 && (
                <button
                  type="button"
                  className="btn btn-secondary btn-small sa-ghost sa-danger"
                  onClick={() => {
                    if (confirmRemove !== "__all__") setConfirmRemove("__all__");
                    else {
                      setConfirmRemove(null);
                      void removeAllDisconnected();
                    }
                  }}
                  onBlur={() => setConfirmRemove((c) => (c === "__all__" ? null : c))}
                  disabled={busy}
                  title="Forget every disconnected PC and its history"
                >
                  <Trash2 size={12} aria-hidden="true" />
                  {confirmRemove === "__all__"
                    ? `Confirm: remove ${disconnectedCount}`
                    : `Clear disconnected (${disconnectedCount})`}
                </button>
              )}
            </div>
          )}

          {asks.length > 0 && (
            <div className="sa-card sa-asks" aria-label="Requests for access">
              {asks.map(({ device: d, req }) => (
                <div key={req.id} className="sa-ask">
                  <ShieldAlert size={14} aria-hidden="true" className="sa-ask-icon" />
                  <span className="sa-grow">
                    <strong>{d.name}</strong> asks to {describeAsk(req)}
                    <span className="sa-muted"> · {formatAgo(req.createdAt, now)}</span>
                    {req.note && <span className="sa-ask-note">“{req.note}”</span>}
                    {req.kind === "model" && (
                      <span className="sa-muted sa-block">
                        Runs are billed to your account; a bigger model costs more.
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-small"
                    disabled={busy}
                    title="Adds it to this PC's Agent settings, from its next message"
                    onClick={() => void run(() => decideRequest(d.id, req.id, true))}
                  >
                    <Check size={12} aria-hidden="true" />
                    <span>Allow</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    disabled={busy}
                    onClick={() => void run(() => decideRequest(d.id, req.id, false))}
                  >
                    <X size={12} aria-hidden="true" />
                    <span>Deny</span>
                  </button>
                </div>
              ))}
            </div>
          )}

          {share.runs.map((r) => (
            <div key={r.id} className="sa-run" aria-label="Live run">
              <span className="sa-dot sa-dot-ok sa-dot-live" aria-hidden="true" />
              <span className="sa-grow">
                <strong>{r.deviceName}</strong> is running{" "}
                <code className="sa-code">{r.agent}</code> ·{" "}
                <span className="sa-mono">{formatAgo(r.startedAt, now)}</span>
              </span>
              <button
                type="button"
                className="btn btn-secondary btn-small sa-danger"
                onClick={() => void run(() => stopHostRun(r.id))}
              >
                <Square size={11} />
                <span>Stop</span>
              </button>
            </div>
          ))}

          {shownDevices.length ? (
            <div className={`sa-pcs${detailDevice ? " has-drawer" : ""}`}>
              <div className="sa-card sa-list sa-device-list">
                {shownDevices.map((d) => {
                  const pill = deviceTone(d);
                  const tokens = totalTokens(d.usage);
                  const gone = d.state === "disconnected";
                  const selected = detail?.id === d.id;
                  const unread = unreadBy[d.id] ?? 0;
                  return (
                    <article
                      key={d.id}
                      className={`sa-device${selected ? " is-selected" : ""}${gone ? " is-gone" : ""}${unread ? " has-unread" : ""}`}
                      aria-label={d.name}
                    >
                      <button
                        type="button"
                        className="sa-device-open"
                        aria-expanded={selected}
                        title={`Agent settings and usage for ${d.name}`}
                        onClick={() =>
                          selected
                            ? setDetail(null)
                            : openDetail(
                                d.id,
                                // New and the latest thing is its owner writing: open the messages.
                                unread && d.messages?.[d.messages.length - 1]?.from === "pc"
                                  ? "messages"
                                  : gone || unread
                                    ? "usage"
                                    : "permissions"
                              )
                        }
                      >
                        <span className="sa-avatar" aria-hidden="true">
                          {initials(d.name)}
                          <span className={`sa-dot sa-dot-${pill.tone}`} />
                          {unread > 0 && (
                            <span
                              className="sa-unread-count"
                              role="status"
                              aria-label={`${unread} new message${unread === 1 ? "" : "s"}`}
                              title={`${unread} new message${unread === 1 ? "" : "s"}`}
                            >
                              {unread > 99 ? "99+" : unread}
                            </span>
                          )}
                        </span>
                        <span className="sa-device-who">
                          <span className="sa-device-name">
                            <strong>{d.name}</strong>
                            <span className={`sa-badge sa-badge-${pill.tone}`}>{pill.label}</span>
                            {d.activeRunId && (
                              <span className="sa-badge sa-badge-own">running</span>
                            )}
                            {!gone && d.requests?.some((r) => r.status === "pending") && (
                              <span className="sa-badge sa-badge-warn">asks for access</span>
                            )}
                          </span>
                          <span className="sa-device-meta">
                            <span className="sa-mono">{d.address}</span>
                            <span>seen {formatAgo(d.lastSeen, now)}</span>
                            <span>
                              {d.usage.runs} request{d.usage.runs === 1 ? "" : "s"}
                            </span>
                          </span>
                        </span>
                        <span className="sa-device-tokens" title={tokenBreakdown(d.usage)}>
                          <span>
                            <b>{tokensUsed(d.usage)}</b>
                            <span className="sa-muted"> · {formatCost(d.usage.costUsd)}</span>
                          </span>
                          <span className="sa-meter" aria-hidden="true">
                            <i style={{ width: `${(tokens / maxTokens) * 100}%` }} />
                          </span>
                        </span>
                      </button>
                      <SharedAgentMenu
                        label={`More for ${d.name}`}
                        onClose={() => setConfirmRemove((c) => (c === d.id ? null : c))}
                      >
                        {(close) => (
                          <>
                            {!gone && (
                              <MenuItem
                                onClick={() => {
                                  openDetail(d.id, "permissions");
                                  close();
                                }}
                              >
                                Agent settings
                              </MenuItem>
                            )}
                            <MenuItem
                              onClick={() => {
                                openDetail(d.id, "messages");
                                close();
                              }}
                            >
                              Messages
                            </MenuItem>
                            <MenuItem
                              onClick={() => {
                                openDetail(d.id, "usage");
                                close();
                              }}
                            >
                              Usage
                            </MenuItem>
                            <MenuDivider />
                            {!gone && (
                              <MenuItem
                                title="Ends its access now. It stays in the list so you can see its usage."
                                onClick={() => {
                                  close();
                                  void run(() => disconnectDevice(d.id));
                                }}
                              >
                                Disconnect
                              </MenuItem>
                            )}
                            <MenuItem
                              danger
                              title="Ends its access and forgets this PC and its history. It needs a new invite to come back."
                              onClick={() => {
                                if (confirmRemove !== d.id) setConfirmRemove(d.id);
                                else {
                                  setConfirmRemove(null);
                                  close();
                                  void run(() => removeDevice(d.id));
                                }
                              }}
                            >
                              {confirmRemove === d.id ? "Confirm remove" : "Remove…"}
                            </MenuItem>
                          </>
                        )}
                      </SharedAgentMenu>
                    </article>
                  );
                })}
              </div>

              {detailDevice && detail && (
                <aside className="sa-card sa-drawer" aria-label={`${detailDevice.name} details`}>
                  <div className="sa-drawer-head">
                    <span className="sa-avatar" aria-hidden="true">
                      {initials(detailDevice.name)}
                      <span className={`sa-dot sa-dot-${deviceTone(detailDevice).tone}`} />
                    </span>
                    <span className="sa-grow">
                      <strong>{detailDevice.name}</strong>
                      <span className="sa-muted sa-block">
                        {detailDevice.address} · seen {formatAgo(detailDevice.lastSeen, now)}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-small sa-icon-btn sa-ghost"
                      aria-label="Close details"
                      title="Close"
                      onClick={() => setDetail(null)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                  <div className="sa-dtabs" role="tablist" aria-label="Details">
                    {(
                      [
                        ["permissions", "Agent settings"],
                        ["messages", "Messages"],
                        ["usage", "Usage"],
                      ] as const
                    ).map(([panel, label]) => (
                      <button
                        key={panel}
                        type="button"
                        role="tab"
                        aria-selected={detail.panel === panel}
                        className={detail.panel === panel ? "active" : ""}
                        onClick={() => openDetail(detailDevice.id, panel)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {detail.panel === "usage" ? (
                    <DeviceUsage device={detailDevice} now={now} />
                  ) : detail.panel === "messages" ? (
                    <SharedPeerMessages
                      messages={detailDevice.messages ?? []}
                      me="host"
                      otherName={detailDevice.name}
                      blocked={
                        detailDevice.state === "disconnected"
                          ? `${detailDevice.name} is disconnected. It needs a new invite before you can write to it.`
                          : null
                      }
                      sub="Messages with the person on this PC, not your AI agent. They see them in Shared Agent → Joined PCs."
                      onSend={async (text) => {
                        const res = await sendDeviceMessage(detailDevice.id, text);
                        if (!res.ok) return res.error.message;
                        apply(res);
                        return null;
                      }}
                    />
                  ) : (
                    <DevicePermissions
                      // An approved request changes the grants: start the draft from them again.
                      key={`${detailDevice.id}:${JSON.stringify(detailDevice.grants)}`}
                      device={detailDevice}
                      agents={share.agents}
                      apply={apply}
                      onClose={() => setDetail(null)}
                    />
                  )}
                </aside>
              )}
            </div>
          ) : (
            <p className="sa-empty">
              {share.devices.length
                ? "No PCs match this filter."
                : "No PCs have joined yet. Generate an invite link and send it to the other PC."}
            </p>
          )}
        </section>
      </div>

      <div
        className="sa-pane"
        role="tabpanel"
        id="sa-pane-network"
        aria-labelledby="sa-tab-network"
        hidden={tab !== "network"}
      >
        <div className="sa-pane-inner">
          <section className="sa-card sa-list" aria-label="Connection">
            {addresses.length ? (
              <ShareAddresses
                addresses={addresses}
                publicUrl={share.publicUrl}
                copied={copied}
                onCopy={(key, value) => void copy(key, value)}
              />
            ) : (
              <div className="sa-net-row">
                <span className="sa-net-k">Address</span>
                <span className="sa-grow sa-muted">
                  Listening on port {sharePort}, but no network address was found.
                </span>
              </div>
            )}
            <div className="sa-net-row">
              <span className="sa-net-k">Port</span>
              <span className="sa-grow">
                <code className="sa-code">{sharePort}</code>{" "}
                <span className="sa-muted">Stop sharing to change it.</span>
              </span>
            </div>
            <FirewallRow firewall={firewall} port={sharePort} />
            {share.safetyCode && (
              <div className="sa-net-row">
                <span className="sa-net-k">Encryption</span>
                <span className="sa-grow sa-muted">
                  End-to-end · safety code <code className="sa-code">{share.safetyCode}</code>
                </span>
              </div>
            )}
          </section>

          <section className="sa-card sa-internet" aria-labelledby="sa-internet-title">
            <div className="sa-internet-head">
              <h4 id="sa-internet-title">Internet access</h4>
              <span
                className={`sa-badge ${share.publicUrl ? "sa-badge-ok" : ""}`}
                title={
                  share.publicUrl
                    ? "PCs outside your network can join through your tunnel address."
                    : "Only PCs on your own network (same Wi-Fi or LAN) can join."
                }
              >
                {share.publicUrl ? "Enabled" : "LAN only"}
              </span>
            </div>
            {share.publicUrl ? (
              <>
                <div className="sa-row">
                  <code className="sa-tunnel-url">{share.publicUrl}</code>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small sa-danger"
                    onClick={() => void removeTunnel()}
                    disabled={busy}
                  >
                    Turn off
                  </button>
                </div>
                <span className="sa-muted">
                  PCs outside your network can join through this address with an invite link. If the
                  tunnel restarts with a new address, paste the new one.
                </span>
              </>
            ) : (
              <>
                <span className="sa-muted">
                  Optional. Right now only PCs on your own network (same Wi-Fi or LAN) can join. To
                  let PCs outside your network join, point any HTTPS tunnel or reverse proxy at port{" "}
                  <code className="sa-code">{sharePort}</code> on this PC and paste its public https
                  address here. Kai never starts a tunnel for you.
                </span>
                <form
                  className="sa-row"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void saveTunnel();
                  }}
                >
                  <input
                    className="text-input sa-grow sa-mono"
                    aria-label="Tunnel address"
                    placeholder="https://my-pc.example.com"
                    value={tunnelInput}
                    aria-invalid={tunnelInvalid}
                    aria-describedby={tunnelInvalid ? "sa-tunnel-error" : undefined}
                    onChange={(e) => setTunnelInput(e.target.value)}
                  />
                  <button
                    type="submit"
                    className="btn btn-secondary"
                    disabled={busy || !tunnelText || tunnelInvalid}
                  >
                    Use address
                  </button>
                </form>
                {tunnelInvalid && (
                  <span id="sa-tunnel-error" className="error-text sa-line">
                    Use the tunnel&apos;s https address with nothing after the host name, e.g.
                    https://my-pc.example.com
                  </span>
                )}
              </>
            )}
          </section>
        </div>
      </div>
    </div>
  );
};

/** "192.168.1.20:8765" for "http://192.168.1.20:8765". */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/**
 * Windows only: whether the firewall lets other PCs reach the share port, with
 * a one-click fix. Loopback is never filtered, so sharing "works" on this PC
 * while every other PC times out: the usual reason the same-network address fails.
 * Kept at the top so the Network tab can flag a problem before it is opened.
 */
function useFirewall(port: number | null) {
  const [status, setStatus] = useState<FirewallStatus | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (port === null) {
      setStatus(null);
      return;
    }
    let cancelled = false;
    void getFirewallStatus().then((res) => {
      if (!cancelled && res.ok) setStatus(res.value);
    });
    return () => {
      cancelled = true;
    };
  }, [port]);

  const allow = async () => {
    setWorking(true);
    setError(null);
    const res = await allowFirewall();
    setWorking(false);
    if (!res.ok) {
      setError(res.error.message);
      return;
    }
    setStatus(res.value);
    if (!res.value.allowed) setError(res.value.message);
  };

  const shown = status?.supported === true && status.allowed !== null ? status : null;
  return { status: shown, blocked: shown?.allowed === false, working, error, allow };
}

type Firewall = ReturnType<typeof useFirewall>;

const FirewallRow: FC<{ firewall: Firewall; port: number }> = ({ firewall, port }) => {
  const { status, working, error, allow } = firewall;
  if (!status) return null;
  if (status.allowed) {
    return (
      <div className="sa-net-row">
        <span className="sa-net-k">Firewall</span>
        <span className="sa-grow sa-fw-ok" title={status.message}>
          <span className="sa-badge sa-badge-ok">
            <ShieldCheck size={11} aria-hidden="true" /> Allowed
          </span>{" "}
          Windows Firewall allows PCs on your network
        </span>
      </div>
    );
  }
  return (
    <div className="sa-net-row sa-fw-warn" role="status">
      <span className="sa-net-k">Firewall</span>
      <span className="sa-grow">
        <span className="sa-badge sa-badge-warn">
          <ShieldAlert size={11} aria-hidden="true" /> Blocked
        </span>{" "}
        <b>Other PCs may not be able to connect.</b>{" "}
        <span className="sa-muted">
          {status.message} Kai can add one rule for port {port}, limited to your local network
          (Windows asks for permission).
        </span>
        {error && <span className="error-text sa-block">{error}</span>}
      </span>
      <button
        type="button"
        className="btn btn-primary btn-small"
        onClick={() => void allow()}
        disabled={working}
      >
        {working ? "Waiting for Windows…" : "Allow on my network"}
      </button>
    </div>
  );
};

/** The listening addresses, ranked (real network cards first); older services send only urls. */
function addressesOf(share: ShareStatus): ShareAddress[] {
  const l = share.listening;
  if (!l) return [];
  return l.addresses?.length
    ? l.addresses
    : l.urls.map((url) => ({ url, adapter: "", virtual: false }));
}

interface AddressesProps {
  addresses: ShareAddress[];
  publicUrl: string | null;
  copied: string | null;
  onCopy: (key: string, value: string) => void;
}

/**
 * Where PCs join, as rows of the Network tab: the main address (the one invite
 * links use), the internet address if set, and every other adapter folded away
 * with its name, so a WSL or Hyper-V switch is never mistaken for the real one.
 */
const ShareAddresses: FC<AddressesProps> = ({ addresses, publicUrl, copied, onCopy }) => {
  const [primary, ...rest] = addresses;
  const [open, setOpen] = useState(false);
  if (!primary) return null;
  const copyBtn = (key: string, value: string) => (
    <button
      type="button"
      className="sa-addr-copy"
      aria-label={`Copy ${value}`}
      title="Copy"
      onClick={() => onCopy(key, value)}
    >
      {copied === key ? <Check size={12} /> : <Copy size={12} />}
    </button>
  );
  const names = rest.map((a) => a.adapter).filter(Boolean);
  return (
    <div className="sa-addr" aria-label="Addresses PCs join through">
      <div className="sa-net-row">
        <span
          className="sa-net-k"
          title="PCs join with an invite link, not this address. To test the connection, open this address in a browser on the other PC: it should say “This PC is sharing an agent”."
        >
          Same network
        </span>
        <code className="sa-addr-url">{primary.url}</code>
        {primary.adapter && (
          <span className="sa-addr-adapter" title={primary.adapter}>
            {primary.adapter}
          </span>
        )}
        {copyBtn(primary.url, primary.url)}
      </div>
      {publicUrl && (
        <div className="sa-net-row">
          <span className="sa-net-k">
            <Globe size={11} aria-hidden="true" /> Internet
          </span>
          <code className="sa-addr-url">{publicUrl}</code>
          {copyBtn("public", publicUrl)}
        </div>
      )}
      {rest.length > 0 && (
        <div className="sa-net-row sa-net-col">
          <div className="sa-net-line">
            <span className="sa-net-k">Other adapters</span>
            <span className="sa-grow sa-muted sa-addr-names">{!open && names.join(" · ")}</span>
            <button
              type="button"
              className="btn btn-secondary btn-small sa-ghost"
              aria-expanded={open}
              onClick={() => setOpen((o) => !o)}
            >
              {open
                ? "Hide"
                : `${rest.length} other network adapter${rest.length === 1 ? "" : "s"}`}
            </button>
          </div>
          {open && (
            <ul className="sa-addr-list">
              {rest.map((a) => (
                <li key={a.url} className="sa-addr-row">
                  <code className="sa-addr-url">{a.url}</code>
                  {a.adapter && (
                    <span className="sa-addr-adapter" title={a.adapter}>
                      {a.adapter}
                    </span>
                  )}
                  {a.virtual && (
                    <span
                      className="sa-badge"
                      title="A virtual adapter (WSL, Hyper-V, Docker…). Other PCs usually can't reach it."
                    >
                      Virtual
                    </span>
                  )}
                  {copyBtn(a.url, a.url)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
