import { FC, useEffect, useRef, useState } from "react";
import {
  BarChart3,
  Bot,
  Check,
  MessageCircle,
  Pencil,
  ShieldAlert,
  Square,
  SquareTerminal,
  Trash2,
  Unplug,
  X,
} from "lucide-react";
import {
  totalTokens,
  type AccessRequest,
  type ShareDevice,
  type ShareStatus,
} from "../core/sharedAgent/types";
import {
  decideRequest,
  disconnectDevice,
  removeDevice,
  renameDevice,
  sendDeviceMessage,
  stopHostRun,
  type SharedResult,
} from "../services/sharedAgentService";
import { markDeviceSeen, useUnreadByDevice } from "../services/sharedAgentUnread";
import { PcRenameField } from "./SharedAgentRename";
import {
  describeRequest,
  formatAgo,
  formatCompact,
  formatCost,
  requestBlocker,
  requestCount,
  tokenBreakdown,
} from "./sharedAgentViewModel";
import { DevicePermissions, DeviceUsage } from "./SharedAgentDevice";
import { SharedPeerMessages } from "./SharedPeerMessages";
import { MenuDivider, MenuItem, SharedAgentMenu } from "./SharedAgentMenu";

type Panel = "permissions" | "messages" | "usage";
type Filter = "all" | "active" | "disconnected";

interface Decided {
  id: string;
  approved: boolean;
  title: string;
}

const deviceTone = (d: ShareDevice): { label: string; tone: "ok" | "warn" | "bad" | "idle" } =>
  d.state === "connected"
    ? { label: "Connected", tone: "ok" }
    : d.state === "offline"
      ? { label: "Offline", tone: "warn" }
      : { label: "Disconnected", tone: "idle" };

const pendingOf = (d: ShareDevice): AccessRequest[] =>
  d.state === "disconnected" ? [] : (d.requests ?? []).filter((r) => r.status === "pending");

interface DevicesProps {
  share: ShareStatus;
  /** True while this pane is on screen: an open PC's messages count as read only then. */
  visible: boolean;
  now: number;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  apply: (res: SharedResult<ShareStatus>) => boolean;
}

/**
 * "Connected PCs", laid out like "Use a shared agent": the PCs on the left,
 * with "Manage <PC>" (Agent settings, Messages, Usage) under the list, and the
 * selected PC on the right. Its open access requests and live run sit at the
 * top of that side.
 */
export const SharedAgentDevices: FC<DevicesProps> = ({
  share,
  visible,
  now,
  busy,
  setBusy,
  apply,
}) => {
  const devices = share.devices;
  const [filter, setFilter] = useState<Filter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(devices[0]?.id ?? null);
  const [panel, setPanel] = useState<Panel>("permissions");
  const [confirm, setConfirm] = useState<string | null>(null);
  const [decided, setDecided] = useState<Decided[]>([]);
  // Bumped by Cancel in Agent settings: starts the draft again from the saved settings.
  const [draftKey, setDraftKey] = useState(0);
  const unreadBy = useUnreadByDevice();

  const active = devices.filter((d) => d.state !== "disconnected").length;
  const gone = devices.length - active;
  const shown = devices.filter((d) =>
    filter === "all"
      ? true
      : filter === "active"
        ? d.state !== "disconnected"
        : d.state === "disconnected"
  );
  const device = devices.find((d) => d.id === selectedId) ?? shown[0] ?? devices[0] ?? null;
  const isGone = device?.state === "disconnected";
  const shownPanel: Panel = isGone && panel === "permissions" ? "usage" : panel;

  // Keep a PC selected: the first one shown when the selected one is removed.
  useEffect(() => {
    if (!devices.some((d) => d.id === selectedId)) setSelectedId(shown[0]?.id ?? null);
  }, [devices, selectedId, shown]);

  // An open PC's messages are read while the person is looking at them.
  const openId = visible && shownPanel === "messages" ? (device?.id ?? null) : null;
  useEffect(() => {
    if (openId && unreadBy[openId]) markDeviceSeen(openId);
  }, [openId, unreadBy]);

  // Decided lines fade out after a few seconds.
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const select = (d: ShareDevice) => {
    setSelectedId(d.id);
    setConfirm(null);
    // New and the latest thing is its owner writing: open the messages.
    if (unreadBy[d.id] && d.messages?.[d.messages.length - 1]?.from === "pc") setPanel("messages");
  };

  /** The connected PC whose name is being edited. */
  const [renaming, setRenaming] = useState<string | null>(null);

  const run = async (fn: () => Promise<SharedResult<ShareStatus>>) => {
    setBusy(true);
    apply(await fn());
    setBusy(false);
  };

  const decide = async (d: ShareDevice, req: AccessRequest, approve: boolean) => {
    setBusy(true);
    const okay = apply(await decideRequest(d.id, req.id, approve));
    setBusy(false);
    if (!okay) return;
    if (approve) setDraftKey((k) => k + 1);
    setDecided((list) => [
      ...list,
      { id: req.id, approved: approve, title: describeRequest(req).title },
    ]);
    timers.current.push(
      setTimeout(() => setDecided((list) => list.filter((x) => x.id !== req.id)), 4000)
    );
  };

  const clearGone = async () => {
    if (confirm !== "__gone__") {
      setConfirm("__gone__");
      return;
    }
    setConfirm(null);
    setBusy(true);
    for (const d of devices.filter((x) => x.state === "disconnected")) {
      if (!apply(await removeDevice(d.id))) break;
    }
    setBusy(false);
  };

  if (!devices.length) {
    return (
      <div className="sa-pcs-empty">
        <p className="sa-empty">
          No PCs have joined yet. Generate an invite link and send it to the other PC.
        </p>
      </div>
    );
  }

  const maxTokens = Math.max(1, ...devices.map((d) => totalTokens(d.usage)));
  const asks = device ? pendingOf(device) : [];
  const run_ = device?.activeRunId ? share.runs.find((r) => r.id === device.activeRunId) : null;
  const myDecided = device ? decided.filter((x) => !asks.some((a) => a.id === x.id)) : [];
  const unread = device ? (unreadBy[device.id] ?? 0) : 0;

  const tools = device && (
    <SharedAgentMenu
      label={`More for ${device.name}`}
      onClose={() => setConfirm((c) => (c === device.id ? null : c))}
    >
      {(close) => (
        <>
          <MenuItem
            title="Give this PC a name that is easy to remember. Only you see it; that PC is not told."
            onClick={() => {
              close();
              setRenaming(device.id);
            }}
          >
            <Pencil size={13} aria-hidden="true" />
            Rename…
          </MenuItem>
          <MenuDivider />
          {!isGone && (
            <MenuItem
              title="Ends its access now. It stays in the list with its usage."
              onClick={() => {
                close();
                void run(() => disconnectDevice(device.id));
              }}
            >
              <Unplug size={13} aria-hidden="true" />
              Disconnect
            </MenuItem>
          )}
          {!isGone && <MenuDivider />}
          <MenuItem
            danger
            title="Ends its access and forgets this PC and its history. It needs a new invite to come back."
            onClick={() => {
              if (confirm !== device.id) {
                setConfirm(device.id);
                return;
              }
              setConfirm(null);
              close();
              void run(() => removeDevice(device.id));
            }}
          >
            <Trash2 size={13} aria-hidden="true" />
            {confirm === device.id ? "Confirm remove" : "Remove…"}
          </MenuItem>
        </>
      )}
    </SharedAgentMenu>
  );

  return (
    <div className="sa-receive sa-pcs-split">
      <aside className="sa-rail" aria-labelledby="sa-pcs-title">
        <div className="sa-rail-head">
          <h4 id="sa-pcs-title">Connected PCs</h4>
          <span className="sa-badge">{devices.length}</span>
          <span className="sa-grow" />
          {gone > 0 && (
            <button
              type="button"
              className={`btn btn-secondary btn-small sa-ghost sa-danger sa-fixed-sm${
                confirm === "__gone__" ? " is-confirm" : ""
              }`}
              onClick={() => void clearGone()}
              onBlur={() => setConfirm((c) => (c === "__gone__" ? null : c))}
              disabled={busy}
              title={`Forget ${gone} disconnected PC${gone === 1 ? "" : "s"} and their history`}
            >
              <Trash2 size={12} aria-hidden="true" />
              <span>{confirm === "__gone__" ? "Confirm" : "Clear"}</span>
            </button>
          )}
        </div>
        <div className="sa-rail-filter">
          <div className="sa-filter" role="group" aria-label="Show PCs">
            {(
              [
                ["all", "All", devices.length],
                ["active", "Active", active],
                ["disconnected", "Gone", gone],
              ] as const
            ).map(([f, label, n]) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                className={filter === f ? "active" : ""}
                onClick={() => setFilter(f)}
                title={f === "disconnected" ? "Disconnected PCs" : undefined}
              >
                {label} <span className="sa-filter-n">{n}</span>
              </button>
            ))}
          </div>
        </div>
        <ul className="sa-hosts" aria-label="Connected PCs">
          {shown.map((d) => {
            const pill = deviceTone(d);
            const pending = pendingOf(d).length;
            const count = unreadBy[d.id] ?? 0;
            const tokens = totalTokens(d.usage);
            return (
              <li
                key={d.id}
                className={`sa-host${d.id === device?.id ? " is-active" : ""}${
                  d.state === "disconnected" ? " is-gone" : ""
                }`}
              >
                <button
                  type="button"
                  className="sa-host-select"
                  aria-pressed={d.id === device?.id}
                  aria-label={`${d.name}, ${pill.label.toLowerCase()}${
                    pending ? `, ${requestCount(pending)} for access` : ""
                  }${count ? `, ${count} new message${count === 1 ? "" : "s"}` : ""}`}
                  onClick={() => select(d)}
                >
                  <span className={`sa-dot sa-dot-${pill.tone}`} aria-hidden="true" />
                  <span className="sa-host-main">
                    <span className="sa-host-name">
                      <strong>{d.name}</strong>
                      {d.activeRunId && (
                        <span className="sa-activity sa-activity-share" title="Running a task" />
                      )}
                      {pending > 0 && (
                        <span
                          className="sa-badge sa-badge-warn sa-badge-icon"
                          title={`${requestCount(pending)} for access`}
                        >
                          <ShieldAlert size={10} aria-hidden="true" />
                          {pending}
                        </span>
                      )}
                      {count > 0 && (
                        <span className="sa-unread-pill" title={`${count} new messages`}>
                          {count > 99 ? "99+" : count}
                        </span>
                      )}
                    </span>
                    <span className="sa-muted">
                      {d.state === "disconnected" ? "disconnected" : d.address} ·{" "}
                      <span className="sa-tokens" title={tokenBreakdown(d.usage)}>
                        <b>{formatCompact(tokens)}</b> tokens
                      </span>
                    </span>
                    <span className="sa-meter" aria-hidden="true">
                      <i style={{ width: `${(tokens / maxTokens) * 100}%` }} />
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
          {!shown.length && <li className="sa-muted sa-rail-none">No PCs match this filter.</li>}
        </ul>
        {device && (
          <div className="sa-rail-foot" role="tablist" aria-label={`Manage ${device.name}`}>
            <span className="sa-rail-foot-title">
              Manage <b>{device.name}</b>
            </span>
            {(
              [
                [
                  "permissions",
                  Bot,
                  "Agent settings",
                  isGone
                    ? "disconnected"
                    : asks.length
                      ? `${requestCount(asks.length)} waiting`
                      : "what it may use",
                ],
                ["messages", MessageCircle, "Messages", "with the person on it"],
                [
                  "usage",
                  BarChart3,
                  "Usage",
                  `${formatCompact(totalTokens(device.usage))} tokens · ${formatCost(device.usage.costUsd)}`,
                ],
              ] as const
            ).map(([key, Icon, label, sub]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={shownPanel === key}
                className={`sa-rail-item${shownPanel === key ? " is-active" : ""}`}
                disabled={key === "permissions" && isGone}
                onClick={() => setPanel(key)}
              >
                <Icon size={15} aria-hidden="true" />
                <span className="sa-rail-item-main">
                  <span>{label}</span>
                  <span className="sa-muted">{sub}</span>
                </span>
                {key === "messages" && unread > 0 && shownPanel !== "messages" && (
                  <span className="sa-unread-pill" aria-label={`${unread} new`}>
                    {unread > 99 ? "99+" : unread}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
      </aside>

      <div className="sa-chat-col">
        {device && shownPanel === "messages" ? (
          <SharedPeerMessages
            messages={device.messages ?? []}
            me="host"
            otherName={device.name}
            blocked={
              isGone
                ? `${device.name} is disconnected. It needs a new invite before you can write to it.`
                : null
            }
            sub="Messages with the person on this PC, not your AI agent. Uses no tokens."
            actions={tools}
            onSend={async (text) => {
              const res = await sendDeviceMessage(device.id, text);
              if (!res.ok) return res.error.message;
              apply(res);
              return null;
            }}
          />
        ) : (
          device && (
            <section className="sa-chat" aria-labelledby="sa-pc-title">
              <header className="sa-chat-head">
                <div className="sa-chat-who">
                  <div className="sa-chat-title">
                    {renaming === device.id ? (
                      <PcRenameField
                        name={device.name}
                        original={device.pcName}
                        max={64}
                        onSave={async (name) => apply(await renameDevice(device.id, name))}
                        onDone={() => setRenaming(null)}
                      />
                    ) : (
                      <h4 id="sa-pc-title">{device.name}</h4>
                    )}
                    <span className={`sa-badge sa-badge-${deviceTone(device).tone}`}>
                      {deviceTone(device).label}
                    </span>
                  </div>
                  <span className="sa-muted sa-chat-sub">
                    {device.pcName && device.pcName !== device.name ? `${device.pcName} · ` : ""}
                    {device.address} · seen {formatAgo(device.lastSeen, now)} · {device.usage.runs}{" "}
                    request{device.usage.runs === 1 ? "" : "s"}
                  </span>
                </div>
                <div className="sa-chat-tools">{tools}</div>
              </header>
              <div className="sa-pc-body">
                <div className="sa-pc-inner">
                  {run_ && (
                    <div className="sa-run" aria-label="Live run">
                      <span className="sa-activity sa-activity-share" aria-hidden="true" />
                      <span className="sa-grow">
                        Running <code className="sa-code">{run_.agent}</code> · started{" "}
                        <span className="sa-mono">{formatAgo(run_.startedAt, now)}</span>
                      </span>
                      <button
                        type="button"
                        className="btn btn-secondary btn-small sa-danger"
                        onClick={() => void run(() => stopHostRun(run_.id))}
                      >
                        <Square size={11} aria-hidden="true" />
                        <span>Stop</span>
                      </button>
                    </div>
                  )}

                  {(asks.length > 0 || myDecided.length > 0) && (
                    <section className="sa-card sa-asks" aria-labelledby="sa-req-title">
                      <header className="sa-req-head">
                        <ShieldAlert size={14} aria-hidden="true" className="sa-ask-icon" />
                        <h5 id="sa-req-title">Access requests</h5>
                        {asks.length > 0 && <span className="sa-count is-warn">{asks.length}</span>}
                        <span className="sa-grow" />
                        <span className="sa-muted">{device.name} asks for more than it has</span>
                      </header>
                      {asks.map((req) => {
                        const text = describeRequest(req);
                        const blocked = requestBlocker(req, share.agents);
                        return (
                          <div key={req.id} className="sa-ask">
                            <span className="sa-req-icon" aria-hidden="true">
                              {req.kind === "terminal" ? (
                                <SquareTerminal size={14} />
                              ) : (
                                <Bot size={14} />
                              )}
                            </span>
                            <div className="sa-grow">
                              <div className="sa-req-title">
                                <b>{text.title}</b>
                                <span className="sa-muted">{formatAgo(req.createdAt, now)}</span>
                              </div>
                              {req.note && <span className="sa-ask-note">“{req.note}”</span>}
                              <span className="sa-muted sa-block sa-req-detail">{text.detail}</span>
                              {blocked && (
                                <span className="sa-req-block" role="note">
                                  {blocked}
                                </span>
                              )}
                            </div>
                            <div className="sa-req-acts">
                              <button
                                type="button"
                                className="btn btn-secondary btn-small"
                                disabled={busy}
                                onClick={() => void decide(device, req, false)}
                              >
                                <X size={12} aria-hidden="true" />
                                <span>Deny</span>
                              </button>
                              <button
                                type="button"
                                className="btn btn-primary btn-small"
                                disabled={busy || blocked !== null}
                                title={
                                  blocked ??
                                  "Adds it to this PC's Agent settings, from its next message"
                                }
                                onClick={() => void decide(device, req, true)}
                              >
                                <Check size={12} aria-hidden="true" />
                                <span>Allow</span>
                              </button>
                            </div>
                          </div>
                        );
                      })}
                      {myDecided.map((x) => (
                        <div key={x.id} className="sa-ask sa-req-done" role="status">
                          {x.approved ? (
                            <Check size={14} aria-hidden="true" />
                          ) : (
                            <X size={14} aria-hidden="true" />
                          )}
                          <span className="sa-grow">
                            {x.approved ? "Allowed" : "Denied"}: {x.title}
                          </span>
                          <span className="sa-muted">
                            {x.approved
                              ? "from its next message"
                              : "it is told after its next message"}
                          </span>
                        </div>
                      ))}
                    </section>
                  )}

                  {shownPanel === "usage" ? (
                    <DeviceUsage device={device} now={now} />
                  ) : (
                    <DevicePermissions
                      // An approved request changes the grants: start the draft from them again.
                      key={`${device.id}:${draftKey}:${JSON.stringify(device.grants)}`}
                      device={device}
                      agents={share.agents}
                      apply={apply}
                      onClose={() => setDraftKey((k) => k + 1)}
                    />
                  )}
                </div>
              </div>
            </section>
          )
        )}
      </div>
    </div>
  );
};
