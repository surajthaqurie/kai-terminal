/**
 * A joined PC's shared agent in the terminal.
 *
 * In the Shared Agent panel, "Use in terminal" is switched on for one joined
 * PC. Until it is switched off, `kai claude` and `kai opencode` in Kai
 * Terminal chat with that PC's agent right in the tab, with no name to type.
 *
 * It talks to the other PC directly (the same encrypted channel and joined-PC
 * list as the panel), so it works whether or not the panel is open. The agent
 * runs on the other PC, read-only, in an empty folder: it can't see this PC's
 * files, so `/attach <file>` sends one along with the next message. Refused
 * inside an AI agent's session.
 *
 * Only the other PC's owner decides what this PC may use (its account pays).
 * `/request …` asks them for more: terminal use, another agent, another model.
 * They answer with Allow / Deny under Connected PCs; `/requests` shows how it went.
 */
import fs from "fs";
import path from "path";
import readline from "readline";
import type { Readable, Writable } from "stream";
import { defaultSecretStore, type SecretStore } from "../../core/integrations/secretStore";
import {
  ClientError,
  HostsClient,
  displayAddress,
  type HostRecord,
  type WireEvent,
} from "../../core/sharedAgent/client";
import { fromWireTokens, textOf } from "../../core/sharedAgent/events";
import { sharedAgentDir } from "../../core/sharedAgent/hostStore";
import { readTerminalRoute } from "../../core/sharedAgent/terminalRoute";
import {
  MAX_MESSAGE_CHARS,
  MAX_REQUEST_NOTE_CHARS,
  MODEL_RE,
  SHARED_AGENT_NAMES,
  describeAsk,
  isSharedAgentId,
  sameAsk,
  type AccessAsk,
  type AccessRequest,
  type AgentView,
  type SharedAgentId,
} from "../../core/sharedAgent/types";
import { assertNotAgentSessionFor, type GuardDeps } from "../../core/teams/guard";
import { MarkdownStream, Spinner, box } from "../sharedChatUi";

/** The calls this command makes on joined PCs (HostsClient; a fake in tests). */
export type PcClient = Pick<
  HostsClient,
  "list" | "get" | "me" | "startRun" | "poll" | "stop" | "addUsage" | "requestAccess"
>;

export interface PcDeps {
  client?: PcClient;
  secrets?: SecretStore;
  input?: Readable;
  output?: Writable;
  errors?: Writable;
  env?: NodeJS.ProcessEnv;
  processes?: GuardDeps["processes"];
  /** Colors on/off (default: the output is a TTY and NO_COLOR is unset). */
  color?: boolean;
  /** Working folder for `/attach` (default: process.cwd()). */
  cwd?: string;
  /** Overrides `~/.kai/shared-agent` (tests). */
  dir?: string;
}

const POLL_FAILURES_BEFORE_DROP = 3;
const MAX_ATTACH_BYTES = 200_000;

// ------------------------------------------------------------------ output

interface Out {
  line: (s?: string) => void;
  write: (s: string) => void;
  err: (s: string) => void;
  dim: (s: string) => string;
  bold: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  cyan: (s: string) => string;
  /** A color terminal: styled Markdown, spinner, header box. */
  fancy: boolean;
  columns: () => number;
  stream: Writable;
}

function makeOut(deps: PcDeps): Out {
  const out = deps.output ?? process.stdout;
  const errs = deps.errors ?? process.stderr;
  const env = deps.env ?? process.env;
  const color =
    deps.color ??
    (Boolean((out as NodeJS.WriteStream).isTTY) && !env.NO_COLOR && env.TERM !== "dumb");
  const sgr = (code: string) => (s: string) => (color ? `\u001b[${code}m${s}\u001b[0m` : s);
  return {
    fancy: color && Boolean((out as NodeJS.WriteStream).isTTY),
    columns: () => (out as NodeJS.WriteStream).columns || 80,
    stream: out,
    line: (s = "") => void out.write(`${s}\n`),
    write: (s) => void out.write(s),
    err: (s) => void errs.write(`${s}\n`),
    dim: sgr("2"),
    bold: sgr("1"),
    green: sgr("32"),
    yellow: sgr("33"),
    red: sgr("31"),
    cyan: sgr("36"),
  };
}

const compact = (n: number): string =>
  n < 1000
    ? String(n)
    : n < 1_000_000
      ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`
      : `${(n / 1e6).toFixed(1)}M`;
const cost = (v: unknown): string =>
  typeof v === "number" && Number.isFinite(v) && v > 0
    ? ` · $${v < 0.01 ? v.toFixed(4) : v.toFixed(2)}`
    : "";

// ------------------------------------------------------------------ the switch

/**
 * The joined PC that "Use in terminal" is on for, if it is still joined and
 * connected. Cheap: two small files, no network.
 */
export function terminalHost(deps: PcDeps = {}): HostRecord | null {
  try {
    const id = readTerminalRoute(deps.dir ?? sharedAgentDir());
    if (!id) return null;
    const host = (deps.client ?? defaultClient(deps)).get(id);
    return host?.connected ? host : null;
  } catch {
    return null;
  }
}

function defaultClient(deps: PcDeps): PcClient {
  return new HostsClient({
    secrets: deps.secrets ?? defaultSecretStore(),
    file: path.join(deps.dir ?? sharedAgentDir(), "hosts.json"),
  });
}

/** `-p "…"` / `--print "…"` after `kai claude`: ask once and print the answer. */
export function printMessage(args: string[]): string | null {
  const i = args.findIndex((a) => a === "-p" || a === "--print");
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : null;
}

// ------------------------------------------------------------------ entry

/**
 * `kai claude` / `kai opencode` while "Use in terminal" is on: the agent of
 * that joined PC, in this tab. `args` are what followed the agent's name.
 */
export async function runSharedAgent(
  agent: SharedAgentId,
  host: HostRecord,
  args: string[],
  deps: PcDeps = {}
): Promise<number> {
  const out = makeOut(deps);
  try {
    await assertNotAgentSessionFor(
      {
        what: "A shared PC's agent",
        hint: "The other PC's owner shared it with you, not with an AI agent. Run it yourself in a Kai Terminal tab.",
      },
      deps.env ?? process.env,
      { processes: deps.processes }
    );
  } catch (e) {
    out.err(`[kai] ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }

  const client = deps.client ?? defaultClient(deps);
  const name = SHARED_AGENT_NAMES[agent];
  const turnOff = "Turn off “Use in terminal” in AI Providers → Shared Agent to use this PC's own.";
  let agents: AgentView[];
  try {
    const me = await client.me(host.id);
    if (me.terminalAllowed === false) {
      out.err(
        `[kai] ${host.name} doesn't let this PC use its agents from the terminal. Chat with them in AI Providers → Shared Agent instead.`
      );
      await offerAsk(client, host, { kind: "terminal" }, me.requests, out, deps);
      out.err(`[kai] ${turnOff}`);
      return 1;
    }
    agents = me.agents;
    if (!agents.some((a) => a.id === agent && a.available)) {
      const shared = agents.filter((a) => a.available).map((a) => a.name);
      out.err(
        `[kai] ${host.name} doesn't share ${name} with this PC${shared.length ? ` (it shares ${shared.join(", ")})` : ""}.`
      );
      await offerAsk(client, host, { kind: "agent", agent }, me.requests, out, deps);
      out.err(`[kai] ${turnOff}`);
      return 1;
    }
  } catch (e) {
    out.err(`[kai] ${errText(e, host)}`);
    out.err(`[kai] ${turnOff}`);
    return 1;
  }
  const once = printMessage(args);
  if (once !== null) return askOnce(client, host, agent, once, out);
  return chat(client, host, agent, agents, out, deps);
}

// ------------------------------------------------------------------ asking for more

/**
 * Refused before the chat starts: on a real terminal, offer to ask the host's
 * owner for it (y/N); otherwise say how. Never asks twice for the same thing.
 */
async function offerAsk(
  client: PcClient,
  host: HostRecord,
  ask: AccessAsk,
  known: AccessRequest[],
  out: Out,
  deps: PcDeps
): Promise<void> {
  const last = [...known].reverse().find((r) => sameAsk(r, ask));
  if (last?.status === "pending") {
    out.err(`[kai] You already asked; waiting for ${host.name}'s owner to answer.`);
    return;
  }
  if (last?.status === "denied") out.err(`[kai] ${host.name}'s owner said no last time.`);
  const input = deps.input ?? process.stdin;
  if (!(input as NodeJS.ReadStream).isTTY) {
    out.err(
      `[kai] To ask for it, click "Ask for access" in AI Providers → Shared Agent, or run this in a terminal.`
    );
    return;
  }
  const yes = await new Promise<boolean>((resolve) => {
    const rl = readline.createInterface({ input, output: deps.errors ?? process.stderr });
    rl.question(`[kai] Ask ${host.name}'s owner to let you ${askText(ask)}? [y/N] `, (a) => {
      rl.close();
      resolve(/^\s*y(es)?\s*$/i.test(a));
    });
    rl.on("SIGINT", () => {
      rl.close();
      resolve(false);
    });
  });
  if (!yes) return;
  try {
    await client.requestAccess(host.id, ask);
    out.err(
      `[kai] Asked. ${host.name}'s owner sees it under Connected PCs; try again once they allow it.`
    );
  } catch (e) {
    out.err(`[kai] ${errText(e, host)}`);
  }
}

/** The ask, from this PC's side: "use your terminal" rather than "its terminal". */
const askText = (a: AccessAsk): string =>
  describeAsk(a).replace("your agents from its terminal", "its agents from your terminal");

/** One line about a request, for `/requests`. */
function requestLine(r: AccessRequest, out: Out): string {
  const mark =
    r.status === "approved"
      ? out.green("✓ allowed")
      : r.status === "denied"
        ? out.red("✕ denied")
        : out.yellow("… waiting");
  return `  ${mark} ${out.dim(`— ${askText(r)}${r.note ? ` (“${r.note}”)` : ""}`)}`;
}

/**
 * `/request terminal [note]`, `/request agent <claude|opencode> [note]`,
 * `/request model <name> [note]` (the model is for the agent in use).
 */
export function parseRequestCommand(
  rest: string,
  agent: SharedAgentId
): { ask: AccessAsk } | { error: string } {
  const words = rest.trim().split(/\s+/).filter(Boolean);
  const what = (words.shift() ?? "").toLowerCase();
  let ask: AccessAsk;
  if (what === "terminal") ask = { kind: "terminal" };
  else if (what === "agent") {
    const id = (words.shift() ?? "").toLowerCase();
    if (!isSharedAgentId(id))
      return { error: "Say which agent: /request agent claude or /request agent opencode" };
    ask = { kind: "agent", agent: id };
  } else if (what === "model") {
    const model = words.shift() ?? "";
    if (!model) return { error: "Say which model: /request model opus" };
    if (!MODEL_RE.test(model)) return { error: `${model.slice(0, 40)} is not a model name.` };
    ask = { kind: "model", agent, model };
  } else {
    return {
      error:
        "Ask for: /request model <name> · /request agent <claude|opencode> · /request terminal  (add a note after it)",
    };
  }
  const note = words.join(" ");
  if (note.length > MAX_REQUEST_NOTE_CHARS) {
    return { error: `Keep the note under ${MAX_REQUEST_NOTE_CHARS} characters.` };
  }
  if (note) ask.note = note;
  return { ask };
}

// ------------------------------------------------------------------ one turn

interface TurnResult {
  status: string;
  sessionId: string | null;
  error: string;
}

interface Turn {
  stop: () => void;
  done: Promise<TurnResult>;
}

/**
 * Sends one message and streams the answer to `out`. `stop()` asks the PC to
 * stop the run; `done` resolves when it really ended.
 */
function runTurn(
  client: PcClient,
  host: HostRecord,
  agent: SharedAgentId,
  message: string,
  session: string | null,
  out: Out,
  /** How to stop, shown by the spinner. */
  stopHint = "ctrl+c to stop"
): Turn {
  const aborter = new AbortController();
  let stopped = false;
  let runId: string | null = null;
  const started = Date.now();

  // Output: styled Markdown and a spinner on a color terminal, plain text otherwise.
  let plainAtStart = true;
  const md = out.fancy ? new MarkdownStream((t) => raw(t), out.columns) : null;
  const atLineStart = () => (md ? md.atLineStart : plainAtStart);
  const spinner = out.fancy ? new Spinner(out.stream, atLineStart, stopHint) : null;
  function raw(t: string) {
    if (!t) return;
    spinner?.hide();
    out.write(t);
  }
  const text = (t: string) => {
    if (!t) return;
    if (md) return md.push(t);
    raw(t);
    plainAtStart = t.endsWith("\n");
  };
  const breakLine = () => {
    if (md) md.breakLine();
    else if (!plainAtStart) {
      raw("\n");
      plainAtStart = true;
    }
  };
  const note = (t: string) => {
    breakLine();
    raw(`${t}\n`);
  };

  const done = (async (): Promise<TurnResult> => {
    spinner?.start();
    try {
      return await play();
    } finally {
      spinner?.stop();
    }
  })();

  async function play(): Promise<TurnResult> {
    let run: { runId: string; sessionId: string };
    try {
      run = await client.startRun(host.id, { agent, message, session, source: "terminal" });
    } catch (e) {
      return {
        status: stopped ? "stopped" : "failed",
        sessionId: session,
        error: errText(e, host),
      };
    }
    runId = run.runId;
    if (stopped) await client.stop(host.id, run.runId);

    let after = 0;
    let failures = 0;
    let end: WireEvent | null = null;
    let streamed = false; // a delta was printed since the last full text block

    for (;;) {
      let batch: { events: WireEvent[]; finished: boolean };
      try {
        batch = await client.poll(host.id, run.runId, after, aborter.signal);
        failures = 0;
      } catch (e) {
        if (stopped) {
          // The stop was sent; wait (bounded) for the PC to confirm, then leave.
          await settle(client, host, run.runId, after);
          break;
        }
        if (
          e instanceof ClientError &&
          e.code === "unreachable" &&
          ++failures < POLL_FAILURES_BEFORE_DROP
        ) {
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
        breakLine();
        return {
          status: "failed",
          sessionId: run.sessionId,
          error:
            e instanceof ClientError && (e.code === "unreachable" || e.code === "removed")
              ? `${host.name} stopped answering. Send your message again when it is back.`
              : errText(e, host),
        };
      }
      for (const ev of batch.events) {
        after = Math.max(after, ev.seq);
        switch (ev.type) {
          case "delta":
            text(textOf(ev.text));
            streamed = true;
            break;
          case "text": {
            if (!streamed) text(textOf(ev.text));
            breakLine();
            streamed = false;
            break;
          }
          case "tool": {
            const detail = textOf(ev.detail) ? `: ${oneLine(textOf(ev.detail))}` : "";
            note(`${out.dim("  ⎿ ")}${out.cyan(textOf(ev.name, "tool"))}${out.dim(detail)}`);
            if (spinner && !stopped) spinner.label = "Working";
            break;
          }
          case "tool_result":
            if (ev.error === true)
              note(out.red(`  ⎿ ${oneLine(textOf(ev.text)) || "tool failed"}`));
            break;
          case "denied":
            note(
              out.yellow(`  ⎿ ${textOf(ev.tool, "tool")} was refused (read-only on ${host.name})`)
            );
            break;
          case "log":
          case "error":
            if (textOf(ev.text).trim()) note(out.dim(`  ${oneLine(textOf(ev.text))}`));
            break;
          case "end":
            end = ev;
            break;
          default:
            break;
        }
      }
      if (batch.finished) break;
    }
    breakLine();
    spinner?.stop();

    const status = stopped ? "stopped" : textOf(end?.status, "failed");
    const tokens = fromWireTokens(end?.tokens);
    if (status !== "stopped") client.addUsage(host.id, tokens, end?.cost_usd ?? null);
    const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    const secs = Math.round((Date.now() - started) / 1000);
    const mark =
      status === "completed"
        ? out.green("✓")
        : status === "stopped"
          ? out.yellow("■ stopped")
          : out.red(`✕ ${status}`);
    out.line(
      `  ${mark}${out.dim(` · ${compact(total)} tokens${cost(end?.cost_usd)} · ${secs}s · ${host.name}`)}`
    );
    return { status, sessionId: run.sessionId, error: textOf(end?.error) };
  }

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (spinner) spinner.label = "Stopping";
      aborter.abort();
      if (runId) void client.stop(host.id, runId);
    },
    done,
  };
}

/** After a stop: waits (at most 4 s) until the PC says the run ended, so the next message isn't refused. */
async function settle(
  client: PcClient,
  host: HostRecord,
  runId: string,
  after: number
): Promise<void> {
  const deadline = Date.now() + 4000;
  let seen = after;
  while (Date.now() < deadline) {
    const batch = await client
      .poll(host.id, runId, seen, AbortSignal.timeout(Math.max(250, deadline - Date.now())))
      .catch(() => null);
    if (!batch || batch.finished) return;
    for (const ev of batch.events) seen = Math.max(seen, ev.seq);
  }
}

const oneLine = (s: string) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > 160 ? `${t.slice(0, 157)}…` : t;
};

function errText(e: unknown, host: HostRecord): string {
  const why = e instanceof Error && e.message ? e.message : "it could not start the chat";
  return why.startsWith(host.name) ? why : `${host.name}: ${why}`;
}

// ------------------------------------------------------------------ modes

async function askOnce(
  client: PcClient,
  host: HostRecord,
  agent: SharedAgentId,
  message: string,
  out: Out
): Promise<number> {
  const text = message.trim();
  if (!text || text.length > MAX_MESSAGE_CHARS) {
    out.err(`[kai] Messages must be 1 to ${MAX_MESSAGE_CHARS} characters.`);
    return 1;
  }
  const turn = runTurn(client, host, agent, text, null, out);
  const onInt = () => turn.stop();
  process.once("SIGINT", onInt);
  try {
    const r = await turn.done;
    if (r.error) out.err(`[kai] ${r.error}`);
    return r.status === "completed" ? 0 : r.status === "stopped" ? 130 : 1;
  } finally {
    process.removeListener("SIGINT", onInt);
  }
}

interface Attachment {
  name: string;
  text: string;
}

function readAttachment(cwd: string, arg: string): Attachment | { error: string } {
  const p = arg.trim().replace(/^["']|["']$/g, "");
  if (!p) return { error: "Say which file: /attach src/app.ts" };
  const full = path.resolve(cwd, p);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(full);
  } catch {
    return { error: `No such file: ${p}` };
  }
  if (!stat.isFile()) return { error: `${p} is not a file.` };
  if (stat.size > MAX_ATTACH_BYTES)
    return {
      error: `${p} is too big to send (${compact(stat.size)} bytes; at most ${compact(MAX_ATTACH_BYTES)}).`,
    };
  const buf = fs.readFileSync(full);
  if (buf.includes(0)) return { error: `${p} looks binary; only text files can be sent.` };
  return { name: path.relative(cwd, full) || path.basename(full), text: buf.toString("utf8") };
}

/** The message as sent: what was typed, then each attached file in a fenced block. */
export function composeMessage(typed: string, files: Attachment[]): string {
  if (!files.length) return typed;
  const blocks = files.map(
    (f) => `File: ${f.name}\n\`\`\`\n${f.text.replace(/\r\n/g, "\n")}\n\`\`\``
  );
  return `${typed}\n\n${blocks.join("\n\n")}`;
}

interface ChatState {
  session: string | null;
  pending: Attachment[];
  /** Requests sent from this chat that the host's owner hasn't answered yet. */
  asked: Set<string>;
}

type Action =
  | { kind: "none" }
  | { kind: "exit" }
  | { kind: "send"; message: string }
  | { kind: "ask"; ask: AccessAsk }
  | { kind: "model" }
  | { kind: "requests" };

/** A typed line: a slash command (handled here) or a message to send. */
function command(
  raw: string,
  state: ChatState,
  out: Out,
  cwd: string,
  agent: SharedAgentId
): Action {
  const line = raw.trim();
  if (!line) return { kind: "none" };
  if (line === "/exit" || line === "/quit" || line === "/q") return { kind: "exit" };
  if (line === "/help" || line === "/?") {
    const row = (cmd: string, what: string) =>
      out.line(`  ${out.cyan(cmd.padEnd(16))}${out.dim(what)}`);
    row("/attach <file>", "send a file with your next message");
    row("/files", "what is attached so far");
    row("/clear", "drop the attachments");
    row("/new", "start a new conversation (the agent forgets this one)");
    row("/model", "which model the other PC runs this agent with");
    row("/request …", "ask the other PC's owner for more (see below)");
    row("/requests", "what you asked for, and their answers");
    row("/exit", "leave (Ctrl+D works too)");
    out.line(
      out.dim(
        "  Ask for:  /request model <name> [note]  ·  /request agent <claude|opencode> [note]"
      )
    );
    out.line(
      out.dim(
        "            /request terminal [note]   (the owner allows or denies it in Connected PCs)"
      )
    );
    return { kind: "none" };
  }
  if (line === "/new") {
    state.session = null;
    state.pending = [];
    out.line(out.dim("  New conversation."));
    return { kind: "none" };
  }
  if (line === "/files") {
    out.line(
      out.dim(
        state.pending.length
          ? `  Attached: ${state.pending.map((f) => f.name).join(", ")}`
          : "  Nothing attached."
      )
    );
    return { kind: "none" };
  }
  if (line === "/clear") {
    state.pending = [];
    out.line(out.dim("  Attachments dropped."));
    return { kind: "none" };
  }
  if (line.startsWith("/attach")) {
    const got = readAttachment(cwd, line.slice("/attach".length));
    if ("error" in got) out.line(out.yellow(`  ${got.error}`));
    else {
      state.pending.push(got);
      out.line(
        `  ${out.green("+")} ${out.dim(`Attached ${got.name}. It goes with your next message.`)}`
      );
    }
    return { kind: "none" };
  }
  if (line === "/model") return { kind: "model" };
  if (line === "/requests") return { kind: "requests" };
  if (line === "/request" || line.startsWith("/request ")) {
    const got = parseRequestCommand(line.slice("/request".length), agent);
    if ("error" in got) {
      out.line(out.yellow(`  ${got.error}`));
      return { kind: "none" };
    }
    return { kind: "ask", ask: got.ask };
  }
  if (line.startsWith("/")) {
    out.line(out.yellow(`  Unknown command ${line.split(/\s/)[0]}. /help lists them.`));
    return { kind: "none" };
  }
  const message = composeMessage(line, state.pending);
  if (message.length > MAX_MESSAGE_CHARS) {
    out.line(
      out.yellow(
        `  That is ${message.length.toLocaleString("en-US")} characters; the most is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. /clear the attachments or send less.`
      )
    );
    return { kind: "none" };
  }
  state.pending = [];
  return { kind: "send", message };
}

function header(out: Out, host: HostRecord, name: string, tty: boolean): void {
  const where = `${displayAddress(host.origin)} · end-to-end encrypted`;
  const about = `Runs on ${host.name}, read-only, in an empty folder: it can't see your files. /attach <file> sends one.`;
  const keys = tty
    ? "/help commands · /request asks for more (a model, terminal…) · Esc or Ctrl+C stops an answer · /exit leaves"
    : "/new new conversation · /request asks for more · /exit leave · Ctrl+C stops an answer";
  if (out.fancy) {
    out.line(
      box(
        [
          `${out.green("●")} ${out.bold(name)} ${out.dim("on")} ${out.bold(host.name)}`,
          { dim: where },
          { dim: "" },
          { dim: about },
          { dim: keys },
        ],
        out.columns()
      )
    );
  } else {
    out.line(
      `${out.green("●")} ${out.bold(name)} on ${out.bold(host.name)} ${out.dim(`(${where})`)}`
    );
    out.line(out.dim(`  ${about}`));
    out.line(out.dim(`  ${keys}`));
  }
  out.line();
}

interface ChatCtx {
  client: PcClient;
  host: HostRecord;
  agent: SharedAgentId;
  out: Out;
  cwd: string;
  state: ChatState;
}

async function chat(
  client: PcClient,
  host: HostRecord,
  agent: SharedAgentId,
  agents: AgentView[],
  out: Out,
  deps: PcDeps
): Promise<number> {
  const input = deps.input ?? process.stdin;
  const tty = Boolean((input as NodeJS.ReadStream).isTTY);
  const name = SHARED_AGENT_NAMES[agent];
  header(out, host, name, tty);
  const model = agents.find((a) => a.id === agent)?.model;
  if (model) {
    out.line(
      out.dim(
        `  ${host.name} runs ${name} with the model ${model}. /request model <name> asks for another.`
      )
    );
    out.line();
  }
  const state: ChatState = { session: null, pending: [], asked: new Set() };
  const ctx: ChatCtx = { client, host, agent, out, cwd: deps.cwd ?? process.cwd(), state };
  if (tty) await chatTty(input as NodeJS.ReadStream, ctx, deps);
  else await chatPiped(input, ctx, deps);
  out.line(out.dim(`Left ${name} on ${host.name}.`));
  return 0;
}

/** Sends one message and waits for the whole answer. `watch` sees the turn while it runs. */
async function send(
  ctx: ChatCtx,
  message: string,
  stopHint: string,
  watch: (turn: Turn) => () => void
): Promise<void> {
  const { out, state } = ctx;
  out.line();
  const turn = runTurn(ctx.client, ctx.host, ctx.agent, message, state.session, out, stopHint);
  const unwatch = watch(turn);
  try {
    const r = await turn.done;
    if (r.sessionId) state.session = r.sessionId;
    if (r.error) {
      out.line(out.red(`  ${r.error}`));
      if (/from the terminal/i.test(r.error)) {
        out.line(out.dim("  /request terminal asks the owner to allow it."));
      } else if (/limit/i.test(r.error)) {
        out.line(out.dim("  The other PC's owner sets these limits; ask them to raise it."));
      }
    }
  } finally {
    unwatch();
  }
  await announceAnswers(ctx);
  out.line();
}

/** Runs a slash command that talks to the other PC. */
async function remote(ctx: ChatCtx, act: Action): Promise<void> {
  const { client, host, out, state } = ctx;
  const name = SHARED_AGENT_NAMES[ctx.agent];
  try {
    if (act.kind === "ask") {
      const req = await client.requestAccess(host.id, act.ask);
      state.asked.add(req.id);
      out.line(
        `  ${out.green("✓")} ${out.dim(`Asked ${host.name}'s owner to let you ${askText(act.ask)}. You'll see their answer here; /requests shows it too.`)}`
      );
    } else if (act.kind === "model") {
      const me = await client.me(host.id);
      const model = me.agents.find((a) => a.id === ctx.agent)?.model;
      out.line(
        out.dim(
          `  ${host.name} runs ${name} with ${model ? `the model ${model}` : model === "" ? `${name}'s default model` : "the model its owner chose"}. Only its owner can change it: /request model <name> asks.`
        )
      );
    } else if (act.kind === "requests") {
      const me = await client.me(host.id);
      if (!me.requests.length)
        out.line(out.dim("  You haven't asked for anything. /help shows how."));
      else for (const r of me.requests.slice(-10)) out.line(requestLine(r, out));
    }
  } catch (e) {
    const msg = errText(e, host);
    out.line(
      out.yellow(
        `  ${/already has that/i.test(msg) ? `You already have that on ${host.name}.` : msg}`
      )
    );
  }
}

/** After a turn: tells about requests from this chat that were answered meanwhile. */
async function announceAnswers(ctx: ChatCtx): Promise<void> {
  const { client, host, out, state } = ctx;
  if (!state.asked.size) return;
  let requests: AccessRequest[];
  try {
    requests = (await client.me(host.id)).requests;
  } catch {
    return;
  }
  for (const r of requests) {
    if (!state.asked.has(r.id) || r.status === "pending") continue;
    state.asked.delete(r.id);
    out.line(
      r.status === "approved"
        ? `  ${out.green("✓")} ${out.dim(`${host.name}'s owner allowed it: ${askText(r)}. It applies from your next message.`)}`
        : `  ${out.red("✕")} ${out.dim(`${host.name}'s owner said no: ${askText(r)}.`)}`
    );
  }
}

/**
 * A real terminal: a fresh prompt (sharing history) for each message. While an
 * answer streams there is no prompt, so typing can't scribble over it; only
 * Esc and Ctrl+C are read, and they stop the answer.
 */
async function chatTty(input: NodeJS.ReadStream, ctx: ChatCtx, deps: PcDeps): Promise<void> {
  const { out } = ctx;
  let history: string[] = [];

  const ask = () =>
    new Promise<string | null>((resolve) => {
      const rl = readline.createInterface({
        input,
        output: deps.output ?? process.stdout,
        terminal: true,
        history,
        historySize: 200,
        removeHistoryDuplicates: true,
        prompt: `${out.cyan(out.bold("›"))} `,
      });
      rl.on("history", (h) => (history = h));
      let done = false;
      let lastInterrupt = 0;
      rl.on("line", (l) => {
        done = true;
        rl.close();
        resolve(l);
      });
      rl.on("close", () => {
        if (done) return;
        // Ctrl+D, a second Ctrl+C, or the terminal went away.
        done = true;
        out.line();
        resolve(null);
      });
      rl.on("SIGINT", () => {
        if (rl.line) {
          // Ctrl+C with something typed clears it, like a shell.
          rl.write(null, { ctrl: true, name: "e" });
          rl.write(null, { ctrl: true, name: "u" });
          return;
        }
        const now = Date.now();
        if (now - lastInterrupt < 1500) {
          rl.close();
          return;
        }
        lastInterrupt = now;
        out.line(out.dim("\n  Press Ctrl+C again (or type /exit) to leave."));
        rl.prompt();
      });
      rl.prompt();
    });

  const watchKeys = (turn: Turn) => {
    const onData = (chunk: Buffer | string) => {
      const s = chunk.toString();
      if (s.includes("\u0003") || s === "\u001b") turn.stop();
    };
    try {
      input.setRawMode?.(true);
    } catch {
      /* not a real TTY after all */
    }
    input.on("data", onData);
    input.resume();
    return () => {
      input.removeListener("data", onData);
      input.pause();
      try {
        input.setRawMode?.(false);
      } catch {
        /* ignore */
      }
    };
  };

  for (;;) {
    const line = await ask();
    if (line === null) return;
    const act = command(line, ctx.state, out, ctx.cwd, ctx.agent);
    if (act.kind === "exit") return;
    if (act.kind === "send") await send(ctx, act.message, "esc to stop", watchKeys);
    else if (act.kind !== "none") await remote(ctx, act);
  }
}

/** Piped input: every line in order, each answer finishing before the next. */
function chatPiped(input: Readable, ctx: ChatCtx, deps: PcDeps): Promise<void> {
  const { out } = ctx;
  const rl = readline.createInterface({
    input,
    output: deps.output ?? process.stdout,
    terminal: false,
  });
  const queue: string[] = [];
  let current: Turn | null = null;
  const onInt = () => current?.stop();
  process.on("SIGINT", onInt);

  return new Promise<void>((resolve) => {
    let closed = false;
    let pumping = false;
    let inputEnded = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      process.removeListener("SIGINT", onInt);
      current?.stop();
      resolve();
    };
    const track = (t: Turn) => {
      current = t;
      return () => void (current = null);
    };
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (queue.length && !closed) {
        const act = command(queue.shift()!, ctx.state, out, ctx.cwd, ctx.agent);
        if (act.kind === "exit") {
          queue.length = 0;
          rl.close();
          break;
        }
        if (act.kind === "send") await send(ctx, act.message, "ctrl+c to stop", track);
        else if (act.kind !== "none") await remote(ctx, act);
      }
      pumping = false;
      if (inputEnded) finish();
    };
    rl.on("line", (l) => {
      queue.push(l);
      void pump();
    });
    rl.on("close", () => {
      // Input ran out (or /exit): whatever is queued or answering finishes first.
      inputEnded = true;
      if (!pumping) finish();
    });
  });
}
