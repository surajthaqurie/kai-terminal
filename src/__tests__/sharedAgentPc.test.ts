import fs from "fs";
import os from "os";
import path from "path";
import { PassThrough } from "stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  composeMessage,
  parseRequestCommand,
  printMessage,
  runSharedAgent,
  terminalHost,
  type PcClient,
} from "../cli/commands/shared";
import { readTerminalRoute, writeTerminalRoute } from "../core/sharedAgent/terminalRoute";
import { ClientError, type HostRecord, type WireEvent } from "../core/sharedAgent/client";
import {
  FIREWALL_RULE_NAME,
  allowThroughFirewall,
  firewallStatus,
} from "../core/sharedAgent/firewall";
import {
  emptyUsage,
  type AccessAsk,
  type AccessRequest,
  type AgentView,
} from "../core/sharedAgent/types";

const host = (id: string, name: string, ip: string, connected = true): HostRecord => ({
  id,
  name,
  origin: `http://${ip}:8765`,
  hostName: name,
  connectedAt: "2026-11-30T00:00:00.000Z",
  connected,
  usage: emptyUsage(),
  hostKey: "k",
  deviceId: "d",
});

const claude: AgentView = { id: "claude", name: "Claude Code", available: true };
const opencode: AgentView = { id: "opencode", name: "OpenCode", available: true };

interface FakeOpts {
  hosts: HostRecord[];
  agents?: Record<string, AgentView[] | Error>;
  /** Host ids that don't allow this PC's terminal. */
  noTerminal?: string[];
  events?: WireEvent[];
  /** What the host reports this PC asked for. */
  requests?: AccessRequest[];
}

function fakeClient(o: FakeOpts) {
  const usage = vi.fn();
  const started: Array<{ id: string; agent: string; message: string; session?: string | null }> =
    [];
  const asked: AccessAsk[] = [];
  const client: PcClient = {
    list: () => o.hosts.map((h) => ({ ...h })),
    get: (id) => o.hosts.find((h) => h.id === id),
    me: async (id) => {
      const a = o.agents?.[id] ?? [claude];
      if (a instanceof Error) throw a;
      return {
        hostName: id,
        agents: a,
        latencyMs: 3,
        terminalAllowed: !o.noTerminal?.includes(id),
        requests: o.requests ?? [],
        lastMessageId: "",
      };
    },
    requestAccess: async (_id, ask) => {
      asked.push(ask);
      const req: AccessRequest = {
        ...ask,
        id: `req-${asked.length}`,
        status: "pending",
        createdAt: "2026-11-30T00:00:00.000Z",
      };
      (o.requests ??= []).push(req);
      return req;
    },
    startRun: async (id, req) => {
      started.push({ id, ...req });
      return { runId: `run-${started.length}`, sessionId: `sess-${started.length}` };
    },
    poll: async () => ({
      events: o.events ?? [
        { seq: 1, type: "delta", text: "Hel" },
        { seq: 2, type: "delta", text: "lo" },
        { seq: 3, type: "text", text: "Hello" },
        {
          seq: 4,
          type: "end",
          status: "completed",
          tokens: { input: 10, output: 5 },
          cost_usd: 0.02,
        },
      ],
      finished: true,
    }),
    stop: async () => {},
    addUsage: usage,
  };
  return { client, usage, started, asked };
}

function io(input = "") {
  const out = new PassThrough();
  const err = new PassThrough();
  let stdout = "";
  let stderr = "";
  out.on("data", (c: Buffer) => (stdout += c.toString()));
  err.on("data", (c: Buffer) => (stderr += c.toString()));
  const inp = new PassThrough();
  if (input) inp.end(input);
  return {
    deps: {
      output: out,
      errors: err,
      input: inp,
      env: {},
      processes: async () => [],
      color: false,
    },
    out: () => stdout,
    err: () => stderr,
  };
}

describe("Use in terminal: which PC", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "kai-term-route-"));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is off until a PC is switched on, and follows the switch", () => {
    const { client } = fakeClient({ hosts: [host("a", "DESKTOP-1", "192.168.1.5")] });
    expect(terminalHost({ client, dir })).toBeNull();
    writeTerminalRoute(dir, "a");
    expect(readTerminalRoute(dir)).toBe("a");
    expect(terminalHost({ client, dir })?.name).toBe("DESKTOP-1");
    writeTerminalRoute(dir, null);
    expect(terminalHost({ client, dir })).toBeNull();
  });

  it("ignores a PC that was left or that removed this PC", () => {
    const { client } = fakeClient({ hosts: [host("b", "Gone", "192.168.1.6", false)] });
    writeTerminalRoute(dir, "a");
    expect(terminalHost({ client, dir })).toBeNull();
    writeTerminalRoute(dir, "b");
    expect(terminalHost({ client, dir })).toBeNull();
  });

  it("reads -p from what followed the agent's name", () => {
    expect(printMessage(["-p", "hi"])).toBe("hi");
    expect(printMessage(["--print", "x"])).toBe("x");
    expect(printMessage(["."])).toBeNull();
  });

  it("sends attached files after the typed message", () => {
    expect(composeMessage("look", [])).toBe("look");
    expect(composeMessage("look", [{ name: "a.ts", text: "x\r\ny" }])).toBe(
      "look\n\nFile: a.ts\n```\nx\ny\n```"
    );
  });
});

describe("kai claude / kai opencode on a shared PC", () => {
  const pc = host("a", "DESKTOP-1", "192.168.1.5");

  it("asks once with -p, streams the answer, counts the tokens and exits 0", async () => {
    const { client, usage, started } = fakeClient({ hosts: [pc] });
    const t = io();
    expect(await runSharedAgent("claude", pc, ["-p", "say hello"], { ...t.deps, client })).toBe(0);
    expect(started).toEqual([
      { id: "a", agent: "claude", message: "say hello", session: null, source: "terminal" },
    ]);
    // Streamed pieces are not printed a second time when the whole block arrives.
    expect(t.out().match(/Hello/g)).toHaveLength(1);
    expect(t.out()).toContain("15 tokens · $0.02");
    expect(usage).toHaveBeenCalledWith(
      "a",
      expect.objectContaining({ input: 10, output: 5 }),
      0.02
    );
  });

  it("chats line by line with no PC name, keeps the conversation, and leaves on /exit", async () => {
    const { client, started } = fakeClient({ hosts: [pc], agents: { a: [claude, opencode] } });
    const t = io("first\nsecond\n/exit\n");
    expect(
      await runSharedAgent("opencode", pc, [], { ...t.deps, client, cwd: process.cwd() })
    ).toBe(0);
    expect(started.map((s) => [s.message, s.session])).toEqual([
      ["first", null],
      ["second", "sess-1"],
    ]);
    expect(t.out()).toContain("OpenCode on DESKTOP-1");
    expect(t.out()).toContain("Left OpenCode on DESKTOP-1");
  });

  it("says what the PC shares, and how to switch back, when the agent is not there", async () => {
    const { client } = fakeClient({ hosts: [pc], agents: { a: [opencode] } });
    const t = io();
    expect(await runSharedAgent("claude", pc, ["-p", "x"], { ...t.deps, client })).toBe(1);
    expect(t.err()).toContain(
      "DESKTOP-1 doesn't share Claude Code with this PC (it shares OpenCode)"
    );
    expect(t.err()).toContain("Turn off “Use in terminal”");
  });

  it("explains a host that doesn't allow its agents in this PC's terminal", async () => {
    const { client, started } = fakeClient({ hosts: [pc], noTerminal: ["a"] });
    const t = io();
    expect(await runSharedAgent("claude", pc, ["-p", "x"], { ...t.deps, client })).toBe(1);
    expect(started).toEqual([]);
    expect(t.err()).toContain("DESKTOP-1 doesn't let this PC use its agents from the terminal");
    expect(t.err()).toContain("Turn off “Use in terminal”");
  });

  it("sends /request from the chat, and tells the owner's answer after the next message", async () => {
    const opts = { hosts: [pc] } as FakeOpts;
    const { client, asked } = fakeClient(opts);
    const t = io("/request model opus need deeper review\n/requests\nhi\n/exit\n");
    // The owner allows it while the chat goes on.
    const real = client.startRun;
    client.startRun = async (id, req) => {
      for (const r of opts.requests ?? []) r.status = "approved";
      return real(id, req);
    };
    expect(await runSharedAgent("claude", pc, [], { ...t.deps, client })).toBe(0);
    expect(asked).toEqual([
      { kind: "model", agent: "claude", model: "opus", note: "need deeper review" },
    ]);
    expect(t.out()).toContain(
      "Asked DESKTOP-1's owner to let you use Claude Code with the model opus"
    );
    expect(t.out()).toContain("… waiting");
    expect(t.out()).toContain("DESKTOP-1's owner allowed it");
  });

  it("does not prompt to ask when the input is not a terminal", async () => {
    const { client, asked } = fakeClient({ hosts: [pc], noTerminal: ["a"] });
    const t = io();
    expect(await runSharedAgent("claude", pc, ["-p", "x"], { ...t.deps, client })).toBe(1);
    expect(asked).toEqual([]);
    expect(t.err()).toContain("Ask for access");
  });

  it("says when terminal use was already asked for", async () => {
    const { client } = fakeClient({
      hosts: [pc],
      noTerminal: ["a"],
      requests: [{ id: "r1", kind: "terminal", status: "pending", createdAt: "" }],
    });
    const t = io();
    expect(await runSharedAgent("claude", pc, ["-p", "x"], { ...t.deps, client })).toBe(1);
    expect(t.err()).toContain("You already asked; waiting for DESKTOP-1's owner");
  });

  it("explains an offline PC", async () => {
    const { client } = fakeClient({
      hosts: [pc],
      agents: { a: new ClientError("unreachable", "Can't reach 192.168.1.5:8765.") },
    });
    const t = io();
    expect(await runSharedAgent("claude", pc, [], { ...t.deps, client })).toBe(1);
    expect(t.err()).toContain("Can't reach 192.168.1.5:8765.");
  });

  it("refuses inside an AI agent's session", async () => {
    const { client } = fakeClient({ hosts: [pc] });
    const t = io();
    expect(
      await runSharedAgent("claude", pc, ["-p", "x"], {
        ...t.deps,
        env: { CLAUDECODE: "1" },
        client,
      })
    ).toBe(1);
    expect(t.err()).toContain("not available inside an AI agent's session");
  });
});

describe("Windows Firewall rule", () => {
  it("is not checked on other systems", async () => {
    expect(await firewallStatus(8765, { platform: "linux" })).toMatchObject({ supported: false });
  });

  it("is allowed only when Kai's rule names this port", async () => {
    const run = vi.fn(async () => ({
      code: 0,
      stdout: `Rule Name: ${FIREWALL_RULE_NAME}\nLocalPort: 8765\n`,
    }));
    expect(await firewallStatus(8765, { platform: "win32", run })).toMatchObject({ allowed: true });
    expect(await firewallStatus(9000, { platform: "win32", run })).toMatchObject({
      allowed: false,
    });
    const none = async () => ({ code: 1, stdout: "No rules match the specified criteria." });
    expect(await firewallStatus(8765, { platform: "win32", run: none })).toMatchObject({
      allowed: false,
    });
  });

  it("adds one local-subnet rule for the port through an elevated prompt", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    let added = false;
    const run = async (file: string, args: string[]) => {
      calls.push({ file, args });
      if (/powershell/i.test(file)) {
        added = true;
        return { code: 0, stdout: "" };
      }
      return added ? { code: 0, stdout: "LocalPort: 8765" } : { code: 1, stdout: "" };
    };
    const res = await allowThroughFirewall(8765, { platform: "win32", run });
    expect(res.allowed).toBe(true);
    const ps = calls.find((c) => /powershell/i.test(c.file))!;
    const command = ps.args[ps.args.length - 1];
    expect(command).toContain("-Verb RunAs");
    expect(command).toContain("localport=8765");
    expect(command).toContain("remoteip=localsubnet");
    expect(command).toContain(`delete rule name="${FIREWALL_RULE_NAME}"`);
  });

  it("explains a declined administrator prompt", async () => {
    const run = async (file: string) =>
      /powershell/i.test(file) ? { code: 1, stdout: "" } : { code: 1, stdout: "" };
    const res = await allowThroughFirewall(8765, { platform: "win32", run });
    expect(res.allowed).toBe(false);
    expect(res.message).toContain("administrator prompt was declined");
  });
});

describe("/request", () => {
  it("reads what is asked for, with a note", () => {
    expect(parseRequestCommand(" terminal please", "claude")).toEqual({
      ask: { kind: "terminal", note: "please" },
    });
    expect(parseRequestCommand("agent OpenCode", "claude")).toEqual({
      ask: { kind: "agent", agent: "opencode" },
    });
    expect(parseRequestCommand("model sonnet", "opencode")).toEqual({
      ask: { kind: "model", agent: "opencode", model: "sonnet" },
    });
  });

  it("refuses what it can't send", () => {
    expect(parseRequestCommand("", "claude")).toHaveProperty("error");
    expect(parseRequestCommand("agent gpt", "claude")).toHaveProperty("error");
    expect(parseRequestCommand("model --auto", "claude")).toHaveProperty("error");
    expect(parseRequestCommand(`terminal ${"x".repeat(300)}`, "claude")).toHaveProperty("error");
  });
});
