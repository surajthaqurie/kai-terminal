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
  SHARED_AGENT_NAMES,
  type AgentView,
  type SharedAgentId,
} from "../../core/sharedAgent/types";
import { assertNotAgentSessionFor, type GuardDeps } from "../../core/teams/guard";

/** The calls this command makes on joined PCs (HostsClient; a fake in tests). */
export type PcClient = Pick<
  HostsClient,
  "list" | "get" | "me" | "startRun" | "poll" | "stop" | "addUsage"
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
    agents = (await client.me(host.id)).agents;
  } catch (e) {
    out.err(`[kai] ${errText(e, host)}`);
    out.err(`[kai] ${turnOff}`);
    return 1;
  }
  if (!agents.some((a) => a.id === agent && a.available)) {
    const shared = agents.filter((a) => a.available).map((a) => a.name);
    out.err(
      `[kai] ${host.name} doesn't share ${name} with this PC${shared.length ? ` (it shares ${shared.join(", ")})` : ""}.`
    );
    out.err(`[kai] ${turnOff}`);
    return 1;
  }

  const once = printMessage(args);
  if (once !== null) return askOnce(client, host, agent, once, out);
  return chat(client, host, agent, out, deps);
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
  out: Out
): Turn {
  const aborter = new AbortController();
  let stopped = false;
  let runId: string | null = null;
  const started = Date.now();

  const done = (async (): Promise<TurnResult> => {
    let run: { runId: string; sessionId: string };
    try {
      run = await client.startRun(host.id, { agent, message, session });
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
    let atLineStart = true;
    const write = (s: string) => {
      if (!s) return;
      out.write(s);
      atLineStart = s.endsWith("\n");
    };
    const note = (s: string) => {
      if (!atLineStart) write("\n");
      write(`${s}\n`);
    };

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
        if (!atLineStart) write("\n");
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
            write(textOf(ev.text));
            streamed = true;
            break;
          case "text": {
            const text = textOf(ev.text);
            if (!streamed) write(text);
            if (!atLineStart) write("\n");
            streamed = false;
            break;
          }
          case "tool":
            note(
              out.dim(
                `  ⎿ ${textOf(ev.name, "tool")}${textOf(ev.detail) ? `: ${oneLine(textOf(ev.detail))}` : ""}`
              )
            );
            break;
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
    if (!atLineStart) write("\n");

    const status = stopped ? "stopped" : textOf(end?.status, "failed");
    const tokens = fromWireTokens(end?.tokens);
    if (status !== "stopped") client.addUsage(host.id, tokens, end?.cost_usd ?? null);
    const total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
    const secs = Math.round((Date.now() - started) / 1000);
    out.line(
      out.dim(
        `  ${status === "completed" ? "✓" : status === "stopped" ? "■ stopped" : `✕ ${status}`} · ${compact(total)} tokens${cost(end?.cost_usd)} · ${secs}s · ${host.name}`
      )
    );
    return { status, sessionId: run.sessionId, error: textOf(end?.error) };
  })();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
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

async function chat(
  client: PcClient,
  host: HostRecord,
  agent: SharedAgentId,
  out: Out,
  deps: PcDeps
): Promise<number> {
  const input = deps.input ?? process.stdin;
  const cwd = deps.cwd ?? process.cwd();
  const name = SHARED_AGENT_NAMES[agent];
  out.line(
    `${out.green("●")} ${out.bold(name)} on ${out.bold(host.name)} ${out.dim(`(${displayAddress(host.origin)}, end-to-end encrypted)`)}`
  );
  out.line(
    out.dim(
      `  Runs on ${host.name}, read-only, in an empty folder: it can't see your files. /attach <file> sends one.`
    )
  );
  out.line(out.dim("  /new new conversation · /exit leave · Ctrl+C stops an answer"));
  out.line();

  const isTTY = Boolean((input as NodeJS.ReadStream).isTTY);
  const rl = readline.createInterface({
    input,
    output: deps.output ?? process.stdout,
    terminal: isTTY,
    prompt: `${out.cyan("›")} `,
  });

  let session: string | null = null;
  let turn: Turn | null = null;
  let pending: Attachment[] = [];
  let lastInterrupt = 0;
  const queue: string[] = [];

  return new Promise<number>((resolve) => {
    let closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      turn?.stop();
      out.line(out.dim(`Left ${name} on ${host.name}.`));
      resolve(0);
    };

    const handle = async (raw: string): Promise<void> => {
      const line = raw.trim();
      if (!line) return;
      if (line === "/exit" || line === "/quit" || line === "/q") {
        queue.length = 0;
        rl.close();
        return;
      }
      if (line === "/help" || line === "/?") {
        out.line(out.dim("  /attach <file>  send a file with your next message"));
        out.line(out.dim("  /files          what is attached so far · /clear drops it"));
        out.line(
          out.dim("  /new            start a new conversation (the agent forgets this one)")
        );
        out.line(out.dim("  /exit           leave (Ctrl+D works too)"));
        return;
      }
      if (line === "/new") {
        session = null;
        pending = [];
        out.line(out.dim("  New conversation."));
        return;
      }
      if (line === "/files") {
        out.line(
          out.dim(
            pending.length
              ? `  Attached: ${pending.map((f) => f.name).join(", ")}`
              : "  Nothing attached."
          )
        );
        return;
      }
      if (line === "/clear") {
        pending = [];
        out.line(out.dim("  Attachments dropped."));
        return;
      }
      if (line.startsWith("/attach")) {
        const got = readAttachment(cwd, line.slice("/attach".length));
        if ("error" in got) out.line(out.yellow(`  ${got.error}`));
        else {
          pending.push(got);
          out.line(out.dim(`  Attached ${got.name}. It goes with your next message.`));
        }
        return;
      }
      if (line.startsWith("/")) {
        out.line(out.yellow(`  Unknown command ${line.split(/\s/)[0]}. /help lists them.`));
        return;
      }
      const message = composeMessage(line, pending);
      if (message.length > MAX_MESSAGE_CHARS) {
        out.line(
          out.yellow(
            `  That is ${message.length.toLocaleString("en-US")} characters; the most is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. /clear the attachments or send less.`
          )
        );
        return;
      }
      pending = [];
      out.line();
      turn = runTurn(client, host, agent, message, session, out);
      const r = await turn.done;
      turn = null;
      if (r.sessionId) session = r.sessionId;
      if (r.error) out.line(out.red(`  ${r.error}`));
      out.line();
    };

    let pumping = false;
    let inputEnded = false;
    const pump = async () => {
      if (pumping) return;
      pumping = true;
      while (queue.length && !closed) await handle(queue.shift()!);
      pumping = false;
      if (inputEnded) finish();
      else if (!closed) rl.prompt();
    };

    rl.on("line", (l) => {
      if (turn && isTTY) {
        out.line(out.dim("  (still answering — press Ctrl+C to stop it first)"));
        return;
      }
      queue.push(l);
      void pump();
    });
    rl.on("SIGINT", () => {
      if (turn) {
        turn.stop();
        out.line(out.dim("\n  Stopping…"));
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
    rl.on("close", () => {
      // Ctrl+D, /exit, or piped input ran out: whatever is queued or answering finishes first.
      inputEnded = true;
      if (!pumping) finish();
    });
    rl.prompt();
  });
}
