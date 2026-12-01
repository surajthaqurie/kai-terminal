import { invoke } from "@tauri-apps/api/core";
import { isTauriAvailable } from "./ptyService";
import type {
  AccessAsk,
  AccessRequest,
  CreatedInvite,
  DeviceGrants,
  DeviceHistory,
  FirewallStatus,
  InviteMinutes,
  JoinedHost,
  PortCheck,
  SharedAgentErrorBody,
  SharedAgentEvent,
  SharedAgentId,
  SharedAgentRequest,
  SharedAgentResponse,
  ShareStatus,
} from "../core/sharedAgent/types";

/** Event the desktop shell forwards for every line the Shared Agent service pushes. */
export const SHARED_AGENT_EVENT = "kai-shared-agent:event";

type Failure = { ok: false; error: SharedAgentErrorBody };
export type SharedResult<T> = { ok: true; value: T } | Failure;

const unavailable = (message: string): Failure => ({
  ok: false,
  error: { code: "unavailable", message },
});

function isFailure(v: unknown): v is Failure {
  const e = (v as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  return (
    typeof v === "object" &&
    v !== null &&
    (v as { ok?: unknown }).ok === false &&
    typeof e?.code === "string" &&
    typeof e?.message === "string"
  );
}

/**
 * One request to the Shared Agent service through the desktop shell. The service
 * owns every rule and all networking (the webview cannot reach the LAN); this only
 * moves JSON. Never throws: outside the desktop app, on an IPC failure or on a
 * malformed reply it resolves with an `unavailable` error the UI can show.
 */
export async function sharedAgentRpc(req: SharedAgentRequest): Promise<SharedAgentResponse> {
  if (!isTauriAvailable()) {
    return unavailable("Shared Agent is part of the desktop app. Open Kai Terminal to use it.");
  }
  let raw: string;
  try {
    raw = await invoke<string>("shared_agent_request_cmd", { requestJson: JSON.stringify(req) });
  } catch (err) {
    // The Rust side never puts the request in its messages.
    return unavailable(typeof err === "string" && err ? err : "Could not reach the kai CLI.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unavailable("The Shared Agent service returned an unreadable response.");
  }
  const ok = (parsed as { ok?: unknown } | null)?.ok;
  if (typeof parsed !== "object" || parsed === null || typeof ok !== "boolean") {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  if (ok === false && !isFailure(parsed)) {
    return unavailable("The Shared Agent service reported an error without details.");
  }
  return parsed as SharedAgentResponse;
}

function pick<T>(res: SharedAgentResponse, key: string): SharedResult<T> {
  if (!res.ok) return res;
  const body = res as unknown as Record<string, unknown>;
  if (body[key] === undefined)
    return unavailable("The Shared Agent service returned an unexpected response.");
  return { ok: true, value: body[key] as T };
}

const done = (res: SharedAgentResponse): SharedResult<true> =>
  res.ok ? { ok: true, value: true } : res;

// ---------------------------------------------------------------------------
// Receive: PCs this PC has joined, and chat
// ---------------------------------------------------------------------------

export async function listHosts(refresh = false): Promise<SharedResult<JoinedHost[]>> {
  const res = await sharedAgentRpc({ op: "hosts_list", refresh });
  if (!res.ok) return res;
  const b = res as { hosts?: JoinedHost[] };
  if (!Array.isArray(b.hosts)) {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  return { ok: true, value: b.hosts };
}

export async function joinHost(link: string, name?: string): Promise<SharedResult<JoinedHost>> {
  return pick<JoinedHost>(await sharedAgentRpc({ op: "host_join", link, name }), "host");
}

export async function leaveHost(hostId: string): Promise<SharedResult<true>> {
  return done(await sharedAgentRpc({ op: "host_leave", hostId }));
}

/**
 * Connects to a joined PC. Only one is connected at a time: the one that was
 * connected is disconnected (it stays paired). Answers with the new list.
 */
export async function connectHost(hostId: string): Promise<SharedResult<JoinedHost[]>> {
  const res = await sharedAgentRpc({ op: "host_connect", hostId });
  if (!res.ok) return res;
  const b = res as { hosts?: JoinedHost[] };
  if (!Array.isArray(b.hosts)) {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  return { ok: true, value: b.hosts };
}

/** Names a joined PC ("" = its own computer name). Answers with the new list. */
export async function renameHost(
  hostId: string,
  name: string
): Promise<SharedResult<JoinedHost[]>> {
  const res = await sharedAgentRpc({ op: "host_rename", hostId, name });
  if (!res.ok) return res;
  const b = res as { hosts?: JoinedHost[] };
  if (!Array.isArray(b.hosts)) {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  return { ok: true, value: b.hosts };
}

/**
 * "Use in terminal": `kai claude` / `kai opencode` in Kai Terminal use this
 * joined PC's agents until it is switched off (null). Answers with the new list.
 */
export async function setTerminalHost(hostId: string | null): Promise<SharedResult<JoinedHost[]>> {
  const res = await sharedAgentRpc({ op: "host_terminal", hostId });
  if (!res.ok) return res;
  const b = res as { hosts?: JoinedHost[] };
  if (!Array.isArray(b.hosts)) {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  return { ok: true, value: b.hosts };
}

/**
 * Asks a joined PC's owner for more access (terminal use, an agent, a model).
 * Answers with the request and the refreshed list of joined PCs.
 */
export async function requestAccess(
  hostId: string,
  ask: AccessAsk
): Promise<SharedResult<{ request: AccessRequest; hosts: JoinedHost[] }>> {
  const res = await sharedAgentRpc({ op: "host_request", hostId, ...ask });
  if (!res.ok) return res;
  const b = res as { request?: AccessRequest; hosts?: JoinedHost[] };
  if (!b.request || !Array.isArray(b.hosts)) {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  return { ok: true, value: { request: b.request, hosts: b.hosts } };
}

async function hostsOf(req: SharedAgentRequest): Promise<SharedResult<JoinedHost[]>> {
  const res = await sharedAgentRpc(req);
  if (!res.ok) return res;
  const b = res as { hosts?: JoinedHost[] };
  if (!Array.isArray(b.hosts)) {
    return unavailable("The Shared Agent service returned an unexpected response.");
  }
  return { ok: true, value: b.hosts };
}

/** Writes to a joined PC's owner (a person, not the AI agent). Answers with the refreshed list. */
export const sendHostMessage = (hostId: string, text: string) =>
  hostsOf({ op: "host_message", hostId, text });

/** Fetches new messages from one joined PC now. Answers with the refreshed list. */
export const refreshHostMessages = (hostId: string) => hostsOf({ op: "host_messages", hostId });

export interface ChatSendInput {
  chatId: string;
  hostId: string;
  agent: SharedAgentId;
  message: string;
  session: string | null;
}

/** Starts a chat turn. The answer streams back as `chat` events. */
export async function sendChat(input: ChatSendInput): Promise<SharedResult<string>> {
  return pick<string>(await sharedAgentRpc({ op: "chat_send", ...input }), "chatId");
}

export async function stopChat(chatId: string): Promise<SharedResult<true>> {
  return done(await sharedAgentRpc({ op: "chat_stop", chatId }));
}

// ---------------------------------------------------------------------------
// Share: this PC as a host
// ---------------------------------------------------------------------------

/** The last status the service sent, so reopening the tab paints at once instead of "Loading…". */
let lastShare: ShareStatus | null = null;
export const peekShareStatus = (): ShareStatus | null => lastShare;

const share = async (req: SharedAgentRequest) => {
  const res = pick<ShareStatus>(await sharedAgentRpc(req), "share");
  if (res.ok) lastShare = res.value;
  return res;
};

export const getShareStatus = (refresh = false) => share({ op: "share_status", refresh });

let warming: Promise<unknown> | null = null;
/**
 * Starts the Shared Agent service and the agent lookup before the tab is shown
 * (e.g. on hover), so the first paint does not wait for the service to boot.
 * Safe to call often: one warm-up at a time, and nothing outside the desktop app.
 */
export function prefetchShareStatus(): void {
  if (warming || lastShare || !isTauriAvailable()) return;
  warming = getShareStatus(true).finally(() => {
    warming = null;
  });
}
export const setSharing = (enabled: boolean, port?: number) =>
  share(port === undefined ? { op: "share_set", enabled } : { op: "share_set", enabled, port });
export const setAgentShared = (agent: SharedAgentId, enabled: boolean) =>
  share({ op: "share_agent", agent, enabled });
/** Sets the model every PC uses with this agent; "" or null = the agent's default. */
export const setAgentModel = (agent: SharedAgentId, model: string | null) =>
  share({ op: "share_agent_model", agent, model: model?.trim() || null });
export const setPublicUrl = (url: string | null) => share({ op: "share_public_url", url });
export const cancelInvite = (id: string) => share({ op: "invite_cancel", inviteId: id });
export const disconnectDevice = (id: string) => share({ op: "device_disconnect", deviceId: id });
export const removeDevice = (id: string) => share({ op: "device_remove", deviceId: id });
/** Names a connected PC here only ("" = the name it gave itself). */
export const renameDevice = (id: string, name: string) =>
  share({ op: "device_rename", deviceId: id, name });
export const stopHostRun = (runId: string) => share({ op: "run_stop", runId });
export const setDeviceGrants = (id: string, grants: DeviceGrants) =>
  share({ op: "device_grants", deviceId: id, grants });
/** Approves (adds to that PC's permissions) or denies what a PC asked for. */
export const decideRequest = (deviceId: string, requestId: string, approve: boolean) =>
  share({ op: "device_request", deviceId, requestId, approve });

/** The host's owner writes to a joined PC's owner. */
export const sendDeviceMessage = (deviceId: string, text: string) =>
  share({ op: "device_message", deviceId, text });

/** Whether a port is free to share on (the service opens it for a moment, then releases it). */
export async function checkPort(port: number): Promise<SharedResult<PortCheck>> {
  return pick<PortCheck>(await sharedAgentRpc({ op: "port_check", port }), "port");
}

/** Windows: does the firewall let other PCs reach the share port? */
export async function getFirewallStatus(): Promise<SharedResult<FirewallStatus>> {
  return pick<FirewallStatus>(await sharedAgentRpc({ op: "firewall_status" }), "firewall");
}

/** Windows: adds Kai's inbound rule for the share port (Windows asks for admin rights). */
export async function allowFirewall(): Promise<SharedResult<FirewallStatus>> {
  return pick<FirewallStatus>(await sharedAgentRpc({ op: "firewall_allow" }), "firewall");
}

export async function getDeviceHistory(id: string): Promise<SharedResult<DeviceHistory>> {
  return pick<DeviceHistory>(
    await sharedAgentRpc({ op: "device_history", deviceId: id }),
    "history"
  );
}

export async function createInvite(
  expiresMinutes: InviteMinutes
): Promise<SharedResult<{ share: ShareStatus; invite: CreatedInvite }>> {
  const res = await sharedAgentRpc({ op: "invite_create", expiresMinutes });
  if (!res.ok) return res;
  const b = res as { share?: ShareStatus; invite?: CreatedInvite };
  if (!b.share || !b.invite)
    return unavailable("The Shared Agent service returned an unexpected response.");
  lastShare = b.share;
  return { ok: true, value: { share: b.share, invite: b.invite } };
}

// ---------------------------------------------------------------------------
// Events and lifecycle
// ---------------------------------------------------------------------------

/** Subscribes to everything the service pushes (chat text, joined-PC changes, ...). */
export async function onSharedAgentEvent(
  handler: (event: SharedAgentEvent) => void
): Promise<() => void> {
  if (!isTauriAvailable()) return () => {};
  try {
    const { listen } = await import("@tauri-apps/api/event");
    return await listen<string>(SHARED_AGENT_EVENT, (e) => {
      if (typeof e.payload !== "string") return;
      try {
        const parsed = JSON.parse(e.payload) as SharedAgentEvent;
        if (parsed && typeof (parsed as { event?: unknown }).event === "string") handler(parsed);
      } catch {
        // A malformed line is ignored.
      }
    });
  } catch {
    return () => {};
  }
}

/** Stops the service: sharing ends and every run is stopped. */
export async function stopSharedAgentService(): Promise<boolean> {
  if (!isTauriAvailable()) return false;
  try {
    return await invoke<boolean>("shared_agent_stop_cmd");
  } catch {
    return false;
  }
}
