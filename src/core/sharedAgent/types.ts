/**
 * Shared Agent: contract between the desktop UI, the Node service and the
 * LAN wire protocol. Pure types and constants (no Node imports), so the React
 * panel can import them too.
 *
 * Two roles, one protocol:
 *  - RECEIVE: this PC joins another PC with a one-time invite link and chats
 *    with the agents that PC shares.
 *  - SHARE: this PC runs a small host server so other PCs can chat with its
 *    local agents (read-only, in an empty folder).
 * Both ends must be Kai Terminal: every call carries {@link KAI_CLIENT_HEADER}
 * and every reply {@link KAI_SERVICE_HEADER}, and each side refuses the other
 * without it. (The wire shape grew out of Agent Bridge's, but Agent Bridge PCs
 * and other HTTP clients are refused.) The headers are a product boundary, not
 * an authentication step: invites and device tokens are what keep strangers out.
 */

/** What a Kai host and a Kai client call themselves on the wire. */
export const KAI_SERVICE = "kai-terminal";
/** Sent by a Kai client on every call to a host. Value: {@link KAI_SERVICE}. */
export const KAI_CLIENT_HEADER = "x-kai-client";
/** Sent by a Kai host on every reply. Value: {@link KAI_SERVICE}. */
export const KAI_SERVICE_HEADER = "x-kai-service";
/** Why a host refuses a caller that is not Kai Terminal. */
export const NOT_KAI_CLIENT =
  "Shared Agent only works between Kai Terminal PCs. Join from Kai Terminal.";

/** The agents that can be shared. Both have a verified non-interactive, read-only mode. */
export const SHARED_AGENT_IDS = ["claude", "opencode"] as const;
export type SharedAgentId = (typeof SHARED_AGENT_IDS)[number];

export const SHARED_AGENT_NAMES: Record<SharedAgentId, string> = {
  claude: "Claude Code",
  opencode: "OpenCode",
};

export function isSharedAgentId(value: unknown): value is SharedAgentId {
  return typeof value === "string" && (SHARED_AGENT_IDS as readonly string[]).includes(value);
}

/** The port the host server listens on until the person picks another. */
export const DEFAULT_SHARE_PORT = 8765;
/** Lowest and highest port a person may choose (below 1024 needs admin rights). */
export const MIN_SHARE_PORT = 1024;
export const MAX_SHARE_PORT = 65535;

/** A valid share port, or null. Accepts a number or the text typed in the port box. */
export function parseSharePort(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\s*\d{1,5}\s*$/.test(value)
        ? Number(value)
        : NaN;
  return Number.isInteger(n) && n >= MIN_SHARE_PORT && n <= MAX_SHARE_PORT ? n : null;
}

/**
 * How long an invite link lives, in minutes. 0 = "until I turn it off": the
 * link stays valid until it is used, cancelled, or sharing is turned off.
 */
export const INVITE_MINUTES = [5, 15, 60, 0] as const;
export type InviteMinutes = (typeof INVITE_MINUTES)[number];
export const INVITE_UNTIL_OFF = 0;
export const MAX_MESSAGE_CHARS = 20_000;

/*
 * Routing is fixed, not a setting: a chat goes to the joined PC's agent first,
 * and when that PC is offline, removed this PC, is busy or fails, this PC's own
 * agent answers instead, automatically. The chat says which one answered.
 */

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageTotals extends TokenTotals {
  runs: number;
  costUsd: number;
}

export const emptyTokens = (): TokenTotals => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
});
export const emptyUsage = (): UsageTotals => ({ ...emptyTokens(), runs: 0, costUsd: 0 });
export const totalTokens = (t: TokenTotals): number =>
  t.input + t.output + t.cacheRead + t.cacheWrite;

export type SharedAgentErrorCode =
  "bad_request" | "unreachable" | "removed" | "rejected" | "busy" | "unavailable" | "failed";

export interface SharedAgentErrorBody {
  code: SharedAgentErrorCode;
  message: string;
}

// ---------------------------------------------------------------------------
// RECEIVE side: PCs this PC has joined
// ---------------------------------------------------------------------------

export interface AgentView {
  id: SharedAgentId;
  name: string;
  available: boolean;
  /** The model the host runs it with for this PC ("" = the agent's default; missing = not said). */
  model?: string;
}

export interface JoinedHost {
  id: string;
  /** What the person calls it (defaults to the host's computer name). */
  name: string;
  hostName: string;
  /** "192.168.1.20:8765" on the LAN, "my-pc.example.com" over the internet. */
  address: string;
  /** True when this PC reaches the host through an internet (tunnel) link. */
  internet: boolean;
  connectedAt: string;
  /** False after the host removed this PC: a new invite link is needed. */
  connected: boolean;
  /**
   * True for the one joined PC this PC is connected to. Only one is connected at
   * a time: joining or connecting to another disconnects this one locally (it
   * stays paired, so Connect brings it back without a new invite).
   */
  active: boolean;
  /** null until the first check has finished. */
  online: boolean | null;
  latencyMs: number | null;
  checkedAt: string | null;
  agents: AgentView[];
  /** Tokens this PC has used through that host (counted here, from the host's own reports). */
  usage: UsageTotals;
  /**
   * The host's safety code ("K7QF-2M9D-XR4T"), from the identity key it proved
   * it holds. Matches the code on the host's Share screen. Empty for rows
   * joined before end-to-end encryption (they must join again).
   */
  safetyCode: string;
  /**
   * True when "Use in terminal" is on for this PC: `kai claude` / `kai opencode`
   * in Kai Terminal use its agents until it is switched off.
   */
  terminal: boolean;
  /**
   * False when the host doesn't let this PC use its agents from the terminal
   * (its Agent settings for this PC). True until the first check says otherwise.
   */
  terminalAllowed: boolean;
  /** What this PC asked the host for, newest last (missing = not known yet / older host). */
  requests?: AccessRequest[];
  /** Messages with the host's owner, oldest first (missing = none yet / older host). */
  messages?: PeerMessage[];
  message?: string;
}

// ---------------------------------------------------------------------------
// SHARE side: this PC as a host
// ---------------------------------------------------------------------------

export interface ShareAgentRow {
  id: SharedAgentId;
  name: string;
  available: boolean;
  version: string;
  error: string;
  enabled: boolean;
  /**
   * The model every PC's runs use with this agent, unless a PC has its own
   * (see {@link DeviceGrants.models}). Empty = the agent's own default.
   */
  model?: string;
}

/**
 * A coding CLI found on this PC that Kai cannot share yet, because it has no
 * non-interactive, read-only mode Kai can enforce. Listed so the person sees
 * every agent they have, and why some cannot be switched on.
 */
export interface ShareOtherCli {
  id: string;
  name: string;
  reason: string;
}

/** One address PCs can join through, with the network adapter it belongs to. */
export interface ShareAddress {
  url: string;
  /** The adapter's name, e.g. "Wi-Fi", "Ethernet" or "vEthernet (WSL)". */
  adapter: string;
  /** A virtual switch (WSL, Hyper-V, Docker…): other PCs usually can't reach it. */
  virtual: boolean;
}

export interface ShareInvite {
  id: string;
  createdAt: string;
  /** null = no time limit: valid until used, cancelled or sharing is turned off. */
  expiresInSeconds: number | null;
}

export type DeviceState = "connected" | "offline" | "disconnected";

/**
 * A model name that may be passed to an agent's command line. It must start with
 * a letter or digit, so it can never be read as a flag ("--auto", "-c").
 */
export const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/#@\-[\]]{0,99}$/;

/** Model names offered while typing; any name matching {@link MODEL_RE} may be entered. */
export const MODEL_SUGGESTIONS: Partial<Record<SharedAgentId, readonly string[]>> = {
  claude: ["sonnet", "opus", "haiku"],
};

/** Longest run a host can allow one PC, and the default. */
export const MAX_RUN_MINUTES_LIMIT = 240;
export const DEFAULT_RUN_MINUTES = 10;
/** Tasks kept per PC in its history (its totals keep counting past this). */
export const MAX_TASKS_PER_DEVICE = 100;

/** Bounds of the per-agent daily token limit a host can set for one PC. */
export const MIN_DAILY_TOKENS = 1_000;
export const MAX_DAILY_TOKENS = 100_000_000;
/**
 * Most requests per hour a host can allow one PC with one agent. The hour is
 * counted from the PC's task history, so it cannot exceed what that keeps.
 */
export const MAX_REQUESTS_PER_HOUR = MAX_TASKS_PER_DEVICE;

/** One agent's limits for one PC. */
export interface AgentLimits {
  /** A run is stopped after this many minutes (1 to {@link MAX_RUN_MINUTES_LIMIT}). */
  maxMinutes: number;
  /** Tokens the PC may use with this agent per day (host's local day). null = no limit. */
  dailyTokens: number | null;
  /** Requests the PC may start with this agent in any hour. null = no limit. */
  perHour: number | null;
}

/**
 * What one joined PC may do on this host. The host-wide agent switch still
 * applies on top: an agent turned off for everyone is off for every PC.
 */
export interface DeviceGrants {
  agents: Record<SharedAgentId, boolean>;
  /**
   * The model this PC's runs use, per agent. Empty / missing = the host-wide
   * model set for that agent ({@link ShareAgentRow.model}), else the agent's default.
   */
  models: Partial<Record<SharedAgentId, string>>;
  /**
   * The time limit for an agent with no row in {@link limits} (permissions saved
   * before limits were per agent). 1 to {@link MAX_RUN_MINUTES_LIMIT}.
   */
  maxMinutes: number;
  /** Each agent's own limits for this PC. Read through {@link limitsFor}. */
  limits?: Partial<Record<SharedAgentId, AgentLimits>>;
  /**
   * May this PC use the shared agents from its terminal (`kai claude` /
   * `kai opencode` with "Use in terminal")? Chat in its app is not affected.
   */
  terminal: boolean;
}

export const defaultGrants = (): DeviceGrants => ({
  agents: Object.fromEntries(SHARED_AGENT_IDS.map((id) => [id, true])) as Record<
    SharedAgentId,
    boolean
  >,
  models: {},
  maxMinutes: DEFAULT_RUN_MINUTES,
  terminal: true,
});

/** One agent's limits for a PC, with the PC-wide time limit for anything not set. */
export function limitsFor(grants: DeviceGrants, agent: SharedAgentId): AgentLimits {
  const row = grants.limits?.[agent];
  return {
    maxMinutes: row?.maxMinutes ?? grants.maxMinutes,
    dailyTokens: row?.dailyTokens ?? null,
    perHour: row?.perHour ?? null,
  };
}

/** What one PC has used of one agent: today's tokens and requests in the last hour. */
export interface AgentUse {
  tokens: number;
  lastHour: number;
}

export class GrantsError extends Error {}

/** Validates permissions sent from the UI. Throws {@link GrantsError} with a readable reason. */
export function parseGrants(value: unknown): DeviceGrants {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GrantsError("Permissions must be an object.");
  }
  const v = value as Record<string, unknown>;
  const out = defaultGrants();

  const agents = v.agents ?? {};
  if (!agents || typeof agents !== "object" || Array.isArray(agents)) {
    throw new GrantsError("Invalid agent list.");
  }
  for (const [id, on] of Object.entries(agents)) {
    if (!isSharedAgentId(id)) throw new GrantsError(`Unknown agent: ${id.slice(0, 40)}`);
    if (typeof on !== "boolean") throw new GrantsError(`Invalid setting for ${id}.`);
    out.agents[id] = on;
  }

  const models = v.models ?? {};
  if (!models || typeof models !== "object" || Array.isArray(models)) {
    throw new GrantsError("Invalid model list.");
  }
  for (const [id, raw] of Object.entries(models)) {
    if (!isSharedAgentId(id)) throw new GrantsError(`Unknown agent: ${id.slice(0, 40)}`);
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== "string") throw new GrantsError(`Invalid model for ${id}.`);
    const model = raw.trim();
    if (!model) continue;
    if (!MODEL_RE.test(model)) {
      throw new GrantsError(`Model name for ${SHARED_AGENT_NAMES[id]} has invalid characters.`);
    }
    out.models[id] = model;
  }

  const minutes = v.maxMinutes ?? DEFAULT_RUN_MINUTES;
  if (
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes < 1 ||
    minutes > MAX_RUN_MINUTES_LIMIT
  ) {
    throw new GrantsError(`Time limit must be 1 to ${MAX_RUN_MINUTES_LIMIT} minutes.`);
  }
  out.maxMinutes = minutes;

  const terminal = v.terminal ?? true;
  if (typeof terminal !== "boolean") throw new GrantsError("Invalid terminal setting.");
  out.terminal = terminal;

  const limits = v.limits ?? {};
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw new GrantsError("Invalid agent limits.");
  }
  for (const [id, raw] of Object.entries(limits)) {
    if (!isSharedAgentId(id)) throw new GrantsError(`Unknown agent: ${id.slice(0, 40)}`);
    if (raw === null || raw === undefined) continue;
    if (typeof raw !== "object" || Array.isArray(raw)) {
      throw new GrantsError(`Invalid limits for ${SHARED_AGENT_NAMES[id]}.`);
    }
    (out.limits ??= {})[id] = parseAgentLimits(raw as Record<string, unknown>, id, minutes);
  }
  return out;
}

const isWhole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

function parseAgentLimits(
  v: Record<string, unknown>,
  id: SharedAgentId,
  fallbackMinutes: number
): AgentLimits {
  const name = SHARED_AGENT_NAMES[id];
  const minutes = v.maxMinutes ?? fallbackMinutes;
  if (!isWhole(minutes) || minutes < 1 || minutes > MAX_RUN_MINUTES_LIMIT) {
    throw new GrantsError(`${name}: time limit must be 1 to ${MAX_RUN_MINUTES_LIMIT} minutes.`);
  }
  const daily = v.dailyTokens ?? null;
  if (daily !== null && (!isWhole(daily) || daily < MIN_DAILY_TOKENS || daily > MAX_DAILY_TOKENS)) {
    throw new GrantsError(
      `${name}: daily token limit must be ${MIN_DAILY_TOKENS.toLocaleString("en-US")} to ${MAX_DAILY_TOKENS.toLocaleString("en-US")}, or empty for no limit.`
    );
  }
  const perHour = v.perHour ?? null;
  if (perHour !== null && (!isWhole(perHour) || perHour < 1 || perHour > MAX_REQUESTS_PER_HOUR)) {
    throw new GrantsError(
      `${name}: requests per hour must be 1 to ${MAX_REQUESTS_PER_HOUR}, or empty for no limit.`
    );
  }
  return { maxMinutes: minutes, dailyTokens: daily, perHour };
}

// ---------------------------------------------------------------------------
// Access requests: a joined PC asks the host for more than it has
// ---------------------------------------------------------------------------

/**
 * What a joined PC can ask its host for:
 *  - `terminal`: use the shared agents from its terminal (`kai claude`).
 *  - `agent`: an agent the host shares, but not with this PC.
 *  - `model`: a different model with one agent (the host's account pays, so
 *    only the host decides; the PC can only ask).
 */
export const ACCESS_REQUEST_KINDS = ["terminal", "agent", "model"] as const;
export type AccessRequestKind = (typeof ACCESS_REQUEST_KINDS)[number];
export type AccessRequestStatus = "pending" | "approved" | "denied";

/** What a PC sends when it asks. */
export interface AccessAsk {
  kind: AccessRequestKind;
  /** Required for `agent` and `model`. */
  agent?: SharedAgentId;
  /** Required for `model`. */
  model?: string;
  /** Why, in the PC owner's words (optional, at most {@link MAX_REQUEST_NOTE_CHARS}). */
  note?: string;
}

export interface AccessRequest extends AccessAsk {
  id: string;
  status: AccessRequestStatus;
  createdAt: string;
  decidedAt?: string;
}

export const MAX_REQUEST_NOTE_CHARS = 200;
/** Open requests one PC may have at once. */
export const MAX_PENDING_REQUESTS = 5;
/** Requests (open and decided) a host keeps per PC, newest last. */
export const MAX_REQUESTS_KEPT = 20;

// ---------------------------------------------------------------------------
// Messages: the people on the host and on a joined PC write to each other
// ---------------------------------------------------------------------------

/** One message between the host's owner and a joined PC's owner (not the AI agent). */
export interface PeerMessage {
  id: string;
  /** Who wrote it: the host's owner or the joined PC's owner. */
  from: "host" | "pc";
  text: string;
  /** ISO time the host received it. */
  at: string;
}

export const MAX_PEER_MESSAGE_CHARS = 2000;
/** Messages a host keeps per PC, newest last. */
export const MAX_PEER_MESSAGES_KEPT = 200;

/** Trims a message and checks its length. Throws {@link GrantsError} when it can't be sent. */
export function parsePeerText(raw: unknown): string {
  if (typeof raw !== "string") throw new GrantsError("Write a message first.");
  const text = raw.replace(/\r\n?/g, "\n").trim();
  if (!text) throw new GrantsError("Write a message first.");
  if (text.length > MAX_PEER_MESSAGE_CHARS) {
    throw new GrantsError(`Messages can be at most ${MAX_PEER_MESSAGE_CHARS} characters.`);
  }
  return text;
}

/** Reads messages from a host's reply, dropping anything malformed. */
export function readPeerMessages(raw: unknown): PeerMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: PeerMessage[] = [];
  for (const m of raw.slice(-MAX_PEER_MESSAGES_KEPT) as Array<Record<string, unknown>>) {
    if (!m || typeof m !== "object") continue;
    if (typeof m.id !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(m.id)) continue;
    if (m.from !== "host" && m.from !== "pc") continue;
    if (typeof m.text !== "string" || !m.text) continue;
    out.push({
      id: m.id,
      from: m.from,
      text: m.text.slice(0, MAX_PEER_MESSAGE_CHARS),
      at: typeof m.at === "string" ? m.at.slice(0, 40) : "",
    });
  }
  return out;
}

/** "use Claude Code with the model opus" — reads after "asks to" / "asked to". */
export function describeAsk(a: AccessAsk): string {
  const name = a.agent ? SHARED_AGENT_NAMES[a.agent] : "the agents";
  switch (a.kind) {
    case "terminal":
      return "use your agents from its terminal";
    case "agent":
      return `use ${name}`;
    case "model":
      return `use ${name} with the model ${a.model ?? "?"}`;
  }
}

/** Validates what a PC asks for. Throws {@link GrantsError} with a readable reason. */
export function parseAccessAsk(value: unknown): AccessAsk {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new GrantsError("A request must be an object.");
  }
  const v = value as Record<string, unknown>;
  if (!(ACCESS_REQUEST_KINDS as readonly unknown[]).includes(v.kind)) {
    throw new GrantsError("Unknown kind of request.");
  }
  const kind = v.kind as AccessRequestKind;
  const out: AccessAsk = { kind };
  if (kind === "agent" || kind === "model") {
    if (!isSharedAgentId(v.agent)) throw new GrantsError("Say which agent.");
    out.agent = v.agent;
  }
  if (kind === "model") {
    const model = typeof v.model === "string" ? v.model.trim() : "";
    if (!model) throw new GrantsError("Say which model.");
    if (!MODEL_RE.test(model)) throw new GrantsError("That model name has invalid characters.");
    out.model = model;
  }
  if (v.note !== undefined && v.note !== null) {
    if (typeof v.note !== "string") throw new GrantsError("Invalid note.");
    // eslint-disable-next-line no-control-regex
    const note = v.note.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
    if (note.length > MAX_REQUEST_NOTE_CHARS) {
      throw new GrantsError(`Keep the note under ${MAX_REQUEST_NOTE_CHARS} characters.`);
    }
    if (note) out.note = note;
  }
  return out;
}

/** Two asks for the same thing (the note doesn't count). */
export const sameAsk = (a: AccessAsk, b: AccessAsk): boolean =>
  a.kind === b.kind && (a.agent ?? "") === (b.agent ?? "") && (a.model ?? "") === (b.model ?? "");

/** True when the PC already has what it asks for. */
export function askGranted(grants: DeviceGrants, a: AccessAsk): boolean {
  switch (a.kind) {
    case "terminal":
      return grants.terminal;
    case "agent":
      return Boolean(a.agent && grants.agents[a.agent]);
    case "model":
      return Boolean(a.agent && grants.agents[a.agent] && grants.models[a.agent] === a.model);
  }
}

/** The PC's permissions with an approved ask added. */
export function grantAsk(grants: DeviceGrants, a: AccessAsk): DeviceGrants {
  const g: DeviceGrants = {
    ...grants,
    agents: { ...grants.agents },
    models: { ...grants.models },
  };
  if (a.kind === "terminal") g.terminal = true;
  else if (a.agent) {
    g.agents[a.agent] = true;
    if (a.kind === "model" && a.model) g.models[a.agent] = a.model;
  }
  return g;
}

export type TaskStatus = "completed" | "failed" | "stopped" | "timeout";

/** One finished run, as the host remembers it. */
export interface DeviceTask {
  id: string;
  agent: SharedAgentId;
  model: string;
  /** The start of what the PC asked, whitespace collapsed (not the full prompt). */
  title: string;
  status: TaskStatus;
  startedAt: string;
  endedAt: string;
  durationS: number;
  tokens: TokenTotals;
  costUsd: number;
  error: string;
}

export interface DeviceHistory {
  deviceId: string;
  usage: UsageTotals;
  byAgent: Partial<Record<SharedAgentId, UsageTotals>>;
  lastUsedAt: string;
  /** Newest first. */
  tasks: DeviceTask[];
}

export interface ShareDevice {
  id: string;
  /** What this PC calls it: the name given here, else the name it gave itself. */
  name: string;
  /** The name that PC gave itself when it joined (missing = older service). */
  pcName?: string;
  address: string;
  state: DeviceState;
  lastSeen: string;
  usage: UsageTotals;
  activeRunId: string | null;
  grants: DeviceGrants;
  /** What it has used of each agent today and in the last hour (missing = older service). */
  today?: Partial<Record<SharedAgentId, AgentUse>>;
  /** What it asked for, newest last (missing = none / older service). */
  requests?: AccessRequest[];
  /** Messages with that PC's owner, oldest first (missing = none / older service). */
  messages?: PeerMessage[];
}

export interface ShareRun {
  id: string;
  deviceName: string;
  agent: SharedAgentId;
  startedAt: string;
}

export interface ShareStatus {
  enabled: boolean;
  /** The port sharing uses (the one listening now, or the next start's). */
  port: number;
  /** Present while the server is listening. `urls` are ranked: real network cards first. */
  listening: { port: number; urls: string[]; addresses?: ShareAddress[] } | null;
  /**
   * The internet (tunnel) address, e.g. `https://my-pc.example.com`. While set
   * (and sharing is on) PCs can also join through it. null = LAN only.
   */
  publicUrl: string | null;
  agents: ShareAgentRow[];
  /** Other coding CLIs installed here that cannot be shared (missing = none found / older service). */
  otherClis?: ShareOtherCli[];
  /** True while installed agents' versions are still being fetched (missing = older service). */
  agentsChecking?: boolean;
  invites: ShareInvite[];
  devices: ShareDevice[];
  runs: ShareRun[];
  /**
   * This host's safety code, present while sharing is on. A joined PC shows the
   * same code; reading them to each other proves no one is in between.
   */
  safetyCode: string | null;
}

export interface CreatedInvite {
  id: string;
  /** The full LAN link. Shown once: only a hash is kept. */
  link: string;
  /** The same invite through the internet address, when one is set. */
  internetLink?: string;
  /** null = no time limit (see {@link INVITE_UNTIL_OFF}). */
  expiresInSeconds: number | null;
}

/** Whether a port is free to share on. */
export interface PortCheck {
  port: number;
  available: boolean;
  /** True when it is taken by this PC's own sharing (so it is fine to keep). */
  ours: boolean;
  message: string;
}

/**
 * Whether Windows Firewall lets other PCs reach the share port. Other systems
 * report `supported: false` (their firewalls rarely block by default).
 */
export interface FirewallStatus {
  supported: boolean;
  /** The port the check was for. */
  port: number;
  /** True when Kai's inbound rule exists for this port. Null when unknown. */
  allowed: boolean | null;
  message: string;
}

// ---------------------------------------------------------------------------
// RPC: one JSON object per line over the service's stdin / stdout
// ---------------------------------------------------------------------------

export type SharedAgentRequest =
  | { op: "ping" }
  | { op: "hosts_list"; refresh?: boolean }
  | { op: "host_join"; link: string; name?: string }
  | { op: "host_leave"; hostId: string }
  /** Connects to this joined PC and disconnects the one that was connected (one at a time). */
  | { op: "host_connect"; hostId: string }
  /** Names a joined PC so it is easy to recognise; "" goes back to its own computer name. */
  | { op: "host_rename"; hostId: string; name: string }
  /** "Use in terminal": this joined PC (only one at a time), or off with null. */
  | { op: "host_terminal"; hostId: string | null }
  | {
      op: "chat_send";
      chatId: string;
      hostId: string | null;
      agent: SharedAgentId;
      message: string;
      session?: string | null;
    }
  | { op: "chat_stop"; chatId: string }
  | { op: "share_status"; refresh?: boolean }
  /** Turns sharing on or off; `port` (only while off) changes the port it listens on. */
  | { op: "share_set"; enabled: boolean; port?: number }
  /** Is this port free? (Tries to open it for a moment, then releases it.) */
  | { op: "port_check"; port: number }
  | { op: "share_agent"; agent: SharedAgentId; enabled: boolean }
  /** Sets (or with null / "", clears) the model every PC uses with this agent. */
  | { op: "share_agent_model"; agent: SharedAgentId; model: string | null }
  /** Sets (or with null, removes) the internet address PCs may join through. */
  | { op: "share_public_url"; url: string | null }
  | { op: "invite_create"; expiresMinutes: InviteMinutes }
  /*
   * Never name a request field `id`: the desktop shell stamps its own numeric
   * request `id` on every line (to match the answer), which would overwrite it.
   */
  | { op: "invite_cancel"; inviteId: string }
  | { op: "device_disconnect"; deviceId: string }
  | { op: "device_remove"; deviceId: string }
  /** Names a connected PC here only; "" goes back to the name it gave itself. */
  | { op: "device_rename"; deviceId: string; name: string }
  | { op: "device_grants"; deviceId: string; grants: DeviceGrants }
  | { op: "device_history"; deviceId: string }
  /** Approves (adds it to that PC's permissions) or denies what a PC asked for. */
  | { op: "device_request"; deviceId: string; requestId: string; approve: boolean }
  /** Asks a joined PC's owner for more access. Answers with the request as the host keeps it. */
  | ({ op: "host_request"; hostId: string } & AccessAsk)
  /** Writes to a joined PC's owner. Answers with the refreshed list of joined PCs. */
  | { op: "host_message"; hostId: string; text: string }
  /** Fetches new messages from one joined PC now (while its Messages view is open). */
  | { op: "host_messages"; hostId: string }
  /** The host's owner writes to a joined PC's owner. Answers with the share status. */
  | { op: "device_message"; deviceId: string; text: string }
  /** Windows: is there an inbound firewall rule for the share port? */
  | { op: "firewall_status" }
  /** Windows: adds that rule (asks for administrator rights once). */
  | { op: "firewall_allow" }
  | { op: "run_stop"; runId: string };

export type SharedAgentResponse =
  | { ok: true; pong?: true }
  | { ok: true; hosts: JoinedHost[] }
  | { ok: true; host: JoinedHost }
  | { ok: true; chatId: string }
  | { ok: true; share: ShareStatus }
  | { ok: true; share: ShareStatus; invite: CreatedInvite }
  | { ok: true; history: DeviceHistory }
  | { ok: true; port: PortCheck }
  | { ok: true; firewall: FirewallStatus }
  | { ok: true; request: AccessRequest; hosts: JoinedHost[] }
  | { ok: false; error: SharedAgentErrorBody };

/** Things the service says without being asked (a line with an `event` key). */
export type SharedAgentEvent =
  | { event: "hosts"; hosts: JoinedHost[] }
  | { event: "share" }
  | { event: "chat"; chatId: string; kind: ChatEventKind; [key: string]: unknown }
  | { event: "service_exit" };

export type ChatEventKind =
  "route" | "session" | "text" | "delta" | "tool" | "tool_result" | "denied" | "log" | "end";
