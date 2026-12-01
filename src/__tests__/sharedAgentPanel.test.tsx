// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultGrants,
  emptyUsage,
  type DeviceHistory,
  type JoinedHost,
  type ShareDevice,
  type SharedAgentEvent,
  type ShareStatus,
} from "../core/sharedAgent/types";

import type { FirewallStatus } from "../core/sharedAgent/types";

const svc = vi.hoisted(() => ({
  listHosts: vi.fn(),
  joinHost: vi.fn(),
  leaveHost: vi.fn(),
  sendChat: vi.fn(),
  stopChat: vi.fn(),
  getShareStatus: vi.fn(),
  setSharing: vi.fn(),
  checkPort: vi.fn(),
  setAgentShared: vi.fn(),
  setAgentModel: vi.fn(),
  createInvite: vi.fn(),
  cancelInvite: vi.fn(),
  disconnectDevice: vi.fn(),
  removeDevice: vi.fn(),
  stopHostRun: vi.fn(),
  setDeviceGrants: vi.fn(),
  getDeviceHistory: vi.fn(),
  onSharedAgentEvent: vi.fn(),
  setPublicUrl: vi.fn(),
  peekShareStatus: vi.fn(() => null),
  getFirewallStatus: vi.fn<() => Promise<{ ok: true; value: FirewallStatus }>>(async () => ({
    ok: true,
    value: { supported: false, port: 8765, allowed: null, message: "" },
  })),
  allowFirewall: vi.fn(),
  setTerminalHost: vi.fn(),
  connectHost: vi.fn(),
  renameHost: vi.fn(),
  renameDevice: vi.fn(),
  decideRequest: vi.fn(),
  sendDeviceMessage: vi.fn(),
  sendHostMessage: vi.fn(),
  refreshHostMessages: vi.fn(),
}));
vi.mock("../services/sharedAgentService", () => svc);

const desktop = vi.hoisted(() => ({ tauri: false }));
vi.mock("../services/ptyService", () => ({ isTauriAvailable: () => desktop.tauri }));
const chatWindow = vi.hoisted(() => ({
  popOutChat: vi.fn(),
  closeChatWindow: vi.fn(),
  closed: null as null | ((open: boolean) => void),
}));
vi.mock("../services/sharedChatWindow", async (orig) => ({
  ...(await orig<typeof import("../services/sharedChatWindow")>()),
  popOutChat: chatWindow.popOutChat,
  closeChatWindow: chatWindow.closeChatWindow,
  isChatPoppedOut: () => false,
  onChatPoppedOut: (fn: (open: boolean) => void) => {
    chatWindow.closed = fn;
    return () => {};
  },
}));

const providers = vi.hoisted(() => ({
  list: [] as {
    id: string;
    name: string;
    available: boolean;
    path: string | null;
    version: string | null;
  }[],
}));
vi.mock("../services/aiCliService", async (orig) => ({
  ...(await orig<typeof import("../services/aiCliService")>()),
  getAiCliDetails: async () =>
    providers.list.map((p) => ({ ...p, install_guidance: "", diagnostic: "" })),
}));

import { SharedAgentPanel } from "../components/SharedAgentPanel";
import { resetJoinedHostsCache } from "../hooks/useJoinedHosts";

const office = (over: Partial<JoinedHost> = {}): JoinedHost => ({
  id: "h1",
  name: "Office-PC",
  hostName: "Office-PC",
  address: "192.168.1.20:8765",
  internet: false,
  connectedAt: "2026-01-01T00:00:00Z",
  connected: true,
  active: true,
  online: true,
  latencyMs: 38,
  checkedAt: null,
  agents: [{ id: "claude", name: "Claude Code", available: true }],
  usage: { input: 10_000, output: 2_000, cacheRead: 480, cacheWrite: 0, runs: 4, costUsd: 0.4 },
  safetyCode: "K7QF-2M9D-XR4T",
  terminal: false,
  terminalAllowed: true,
  ...over,
});
const laptop = office({
  id: "h2",
  name: "Amit-Laptop",
  address: "192.168.1.34",
  active: false,
  online: null,
  latencyMs: null,
  usage: emptyUsage(),
});

const shareStatus = (over: Partial<ShareStatus> = {}): ShareStatus => ({
  enabled: false,
  port: 8765,
  listening: null,
  publicUrl: null,
  agents: [
    {
      id: "claude",
      name: "Claude Code",
      available: true,
      version: "2.1.0",
      error: "",
      enabled: true,
    },
    {
      id: "opencode",
      name: "OpenCode",
      available: false,
      version: "",
      error: "not found",
      enabled: true,
    },
  ],
  invites: [],
  devices: [],
  runs: [],
  safetyCode: null,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let emit: (e: SharedAgentEvent) => void;

const flush = () => act(async () => {});
const text = () => container.textContent ?? "";
const buttonByText = (label: string | RegExp) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
    typeof label === "string" ? b.textContent?.trim() === label : label.test(b.textContent ?? "")
  );
const click = (el: Element | undefined) => {
  if (!el) throw new Error("element not found");
  return act(async () => (el as HTMLElement).click());
};
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(proto.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const sendEvent = (e: SharedAgentEvent) => act(async () => emit(e));
/** Opens a "⋯" menu by its label. */
const openMenu = (label: string) =>
  click(container.querySelector(`button[aria-label="${label}"]`) ?? undefined);
/** Submits the invite link form (the Join button inside it). */
const submitJoin = () =>
  click(container.querySelector<HTMLButtonElement>(".sa-join button[type=submit]") ?? undefined);
const chatEvent = (chatId: string, kind: string, extra: Record<string, unknown> = {}) =>
  ({ event: "chat", chatId, kind, ...extra }) as SharedAgentEvent;

async function mount() {
  await act(async () => {
    root.render(<SharedAgentPanel active />);
  });
  await flush();
}

beforeEach(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.values(svc).forEach((fn) => fn.mockReset());
  localStorage.clear();
  // Every subscriber hears every event, as with the real event bus.
  const handlers = new Set<(e: SharedAgentEvent) => void>();
  emit = (e) => handlers.forEach((h) => h(e));
  svc.onSharedAgentEvent.mockImplementation(async (h: (e: SharedAgentEvent) => void) => {
    handlers.add(h);
    return () => handlers.delete(h);
  });
  resetJoinedHostsCache();
  providers.list = [];
  desktop.tauri = false;
  chatWindow.popOutChat.mockReset().mockResolvedValue(true);
  chatWindow.closeChatWindow.mockReset().mockResolvedValue(true);
  svc.listHosts.mockResolvedValue({ ok: true, value: [office(), laptop] });
  svc.getShareStatus.mockResolvedValue({ ok: true, value: shareStatus() });
  svc.sendChat.mockResolvedValue({ ok: true, value: "chat-1" });
  svc.stopChat.mockResolvedValue({ ok: true, value: true });
  svc.leaveHost.mockResolvedValue({ ok: true, value: true });
  svc.getDeviceHistory.mockResolvedValue({
    ok: false,
    error: { code: "unavailable", message: "No history in this test." },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("Use a shared agent", () => {
  // "Share my agent" is the first tab; these tests start on the other one.
  async function openReceive() {
    await mount();
    await click(buttonByText("Use a shared agent"));
    await flush();
  }
  /** With PCs joined, the invite box opens from "+ Join" over the list. */
  async function openJoinBox() {
    await click(container.querySelector('button[aria-controls="sa-join-pop"]') ?? undefined);
  }

  it("shows each joined PC with the tokens used through it, in Join a PC", async () => {
    await openReceive();
    const join = container.querySelector('[aria-labelledby="sa-join-title"]')!;
    expect(join.textContent).toContain("Office-PC");
    expect(join.textContent).toContain("12,480"); // 10,000 + 2,000 + 480
    expect(join.textContent).toContain("tokens");
    expect(join.textContent).toContain("Amit-Laptop");
    const tokens = join.querySelector<HTMLElement>(".sa-tokens");
    expect(tokens?.title).toContain("Input 10,000");
    // The route card carries no token meters of its own.
    const route = container.querySelector(".sa-route")!;
    expect(route.textContent).not.toContain("tokens");
    expect(text()).not.toContain("host’s Claude");
  });

  it("shows the joined PC's state, and never this PC's own Claude", async () => {
    await openReceive();
    const route = container.querySelector(".sa-route")!;
    expect(route.textContent).toContain("Connected to Office-PC");
    expect(route.textContent).toContain("LIVE");
    expect(route.className).toContain("sa-tone-ok");
    await click(
      container.querySelector<HTMLButtonElement>('button[aria-label="Chat with Amit-Laptop"]')!
    );
    // Paired, but only one PC is connected at a time.
    expect(container.querySelector(".sa-route")!.textContent).toContain("NOT CONNECTED");
    expect(container.querySelector("#sa-chat-title")!.textContent).toBe("Amit-Laptop");
    expect(text()).not.toMatch(/own Claude/i);
  });

  it("says when the connected PC is offline", async () => {
    svc.listHosts.mockResolvedValue({
      ok: true,
      value: [office({ online: false, latencyMs: null }), laptop],
    });
    await openReceive();
    const route = container.querySelector(".sa-route")!;
    expect(route.textContent).toContain("OFFLINE");
    expect(route.className).toContain("sa-tone-bad");
  });

  it("offers only a way to join until a PC is joined: no chat before that", async () => {
    svc.listHosts.mockResolvedValue({ ok: true, value: [] });
    await openReceive();
    expect(text()).toContain("Join a shared agent");
    expect(container.querySelector('input[aria-label="Invite link"]')).toBeTruthy();
    expect(container.querySelector('textarea[aria-label="Message"]')).toBeNull();
    expect(container.querySelector(".sa-chat")).toBeNull();
    expect(text()).not.toMatch(/own Claude/i);

    const studio = office({ id: "h3", name: "Studio-PC", usage: emptyUsage() });
    svc.joinHost.mockResolvedValue({ ok: true, value: studio });
    await type(
      container.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')!,
      `http://192.168.1.50:8765/join#${"a".repeat(43)}.${"f".repeat(43)}`
    );
    await click(buttonByText("Join"));
    expect(container.querySelector("#sa-chat-title")!.textContent).toBe("Studio-PC");
    expect(container.querySelector('textarea[aria-label="Message"]')).toBeTruthy();
  });

  it("shows joined PCs from the last visit at once, before the service answers", async () => {
    await openReceive();
    act(() => root.unmount());
    root = createRoot(container);
    svc.listHosts.mockReturnValue(new Promise(() => {})); // never answers
    await openReceive();
    const receive = container.querySelector(".sa-mode:not([hidden])")!;
    expect(receive.textContent).toContain("Office-PC");
    expect(receive.textContent).not.toContain("Loading…");
  });

  it("validates a pasted invite link at once, picking the link out of a message", async () => {
    await openReceive();
    await openJoinBox();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')!;
    const paste = (value: string) =>
      act(async () => {
        const ev = new Event("paste", { bubbles: true, cancelable: true });
        Object.assign(ev, { clipboardData: { getData: () => value } });
        input.dispatchEvent(ev);
      });

    await paste("not a link");
    expect(text()).toContain("That is not an invite link");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(svc.joinHost).not.toHaveBeenCalled();

    const good = `http://192.168.1.50:8765/join#${"a".repeat(43)}.${"f".repeat(43)}`;
    // A whole chat message around the link, with a trailing full stop.
    await paste(`  Join my agent: <${good}>.\n`);
    expect(text()).not.toContain("That is not an invite link");
    expect(text()).toContain("Invite for 192.168.1.50:8765 (same network). Press Join.");
    expect(input.value).toBe(good);
    expect(input.getAttribute("aria-invalid")).toBe("false");

    // An older Kai's link (no host fingerprint) says what to do about it.
    await paste(`http://192.168.1.50:8765/join#${"a".repeat(43)}`);
    expect(text()).toContain("older Kai Terminal");
  });

  it("puts a link broken over two lines back together", async () => {
    await openReceive();
    await openJoinBox();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')!;
    const good = `http://192.168.1.50:8765/join#${"a".repeat(43)}.${"f".repeat(43)}`;
    await act(async () => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(ev, {
        clipboardData: { getData: () => `${good.slice(0, 60)}\n${good.slice(60)}` },
      });
      input.dispatchEvent(ev);
    });
    expect(input.value).toBe(good);
    svc.joinHost.mockResolvedValue({ ok: true, value: office({ id: "h3", name: "Studio-PC" }) });
    await submitJoin();
    expect(svc.joinHost).toHaveBeenCalledWith(good);
  });

  it("offers Join again for a PC that is already joined", async () => {
    await openReceive();
    await openJoinBox();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')!;
    await type(input, `http://192.168.1.20:8765/join#${"a".repeat(43)}.${"f".repeat(43)}`);
    expect(text()).toContain("You already joined Office-PC");
    expect(buttonByText("Join again")).toBeTruthy();
  });

  it("rejects a bad invite link without calling the service, and joins with a good one", async () => {
    await openReceive();
    await openJoinBox();
    const input = container.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')!;
    await type(input, "http://8.8.8.8:1/join#abcdefghij");
    await submitJoin();
    expect(svc.joinHost).not.toHaveBeenCalled();
    expect(text()).toContain("8.8.8.8 is not one");

    const good = `http://192.168.1.50:8765/join#${"a".repeat(43)}.${"f".repeat(43)}`;
    const studio = office({
      id: "h3",
      name: "Studio-PC",
      address: "192.168.1.50",
      usage: emptyUsage(),
    });
    svc.joinHost.mockResolvedValue({ ok: true, value: studio });
    // The service now lists the new PC too.
    svc.listHosts.mockResolvedValue({ ok: true, value: [office(), laptop, studio] });
    await type(input, good);
    await submitJoin();
    expect(svc.joinHost).toHaveBeenCalledWith(good);
    expect(text()).toContain("Joined Studio-PC.");
    expect(input.value).toBe("");
    expect(container.querySelector("#sa-chat-title")!.textContent).toBe("Studio-PC");
  });

  it("shows why a join failed", async () => {
    svc.joinHost.mockResolvedValue({
      ok: false,
      error: { code: "rejected", message: "This invite link is already used." },
    });
    await openReceive();
    await openJoinBox();
    await type(
      container.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')!,
      `http://192.168.1.50:8765/join#${"a".repeat(43)}.${"f".repeat(43)}`
    );
    await submitJoin();
    expect(container.querySelector("[role=alert]")!.textContent).toContain("already used");
  });

  it("shows the agent with its model in the picker", async () => {
    svc.listHosts.mockResolvedValue({
      ok: true,
      value: [
        office({
          agents: [
            { id: "claude", name: "Claude Code", available: true, model: "opus" },
            { id: "opencode", name: "OpenCode", available: true, model: "" },
          ],
        }),
        laptop,
      ],
    });
    await openReceive();
    const options = [...container.querySelectorAll('select[aria-label="Agent"] option')].map(
      (o) => o.textContent
    );
    expect(options).toEqual(["Claude Code (opus)", "OpenCode (default)"]);
  });

  it("switches Use in terminal on for the selected PC", async () => {
    svc.listHosts.mockResolvedValue({ ok: true, value: [office(), laptop] });
    svc.setTerminalHost.mockResolvedValueOnce({
      ok: true,
      value: [office({ terminal: true }), laptop],
    });
    await openReceive();
    const sw = container.querySelector<HTMLInputElement>(
      'input[aria-label="Use Office-PC in the terminal"]'
    )!;
    expect(sw.checked).toBe(false);
    expect(sw.disabled).toBe(false);
    await click(sw);
    expect(svc.setTerminalHost).toHaveBeenLastCalledWith("h1");
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Use Office-PC in the terminal"]'
      )!.checked
    ).toBe(true);
    // No separate "Terminal uses …" box: the switch is the one place it shows.
    expect(text()).not.toContain("Terminal uses");
  });

  it("can't switch Use in terminal on when the owner doesn't allow it", async () => {
    svc.listHosts.mockResolvedValue({
      ok: true,
      value: [office({ terminalAllowed: false }), laptop],
    });
    await openReceive();
    const sw = container.querySelector<HTMLInputElement>(
      'input[aria-label="Use Office-PC in the terminal"]'
    )!;
    expect(sw.disabled).toBe(true);
    expect(text()).toContain("not allowed by its owner");
  });

  it("lets Use in terminal be turned off", async () => {
    svc.listHosts.mockResolvedValue({ ok: true, value: [office({ terminal: true }), laptop] });
    svc.setTerminalHost.mockResolvedValueOnce({ ok: true, value: [office(), laptop] });
    await openReceive();
    const sw = () =>
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Use Office-PC in the terminal"]'
      )!;
    expect(sw().checked).toBe(true);
    await click(sw());
    expect(svc.setTerminalHost).toHaveBeenLastCalledWith(null);
    expect(sw().checked).toBe(false);
  });

  it("connects one PC at a time: a paired PC shows Connect, and connecting switches", async () => {
    svc.connectHost.mockResolvedValue({
      ok: true,
      value: [office({ active: false, online: null }), { ...laptop, active: true, online: true }],
    });
    await openReceive();
    const rail = container.querySelector('[aria-labelledby="sa-join-title"]')!;
    expect(rail.textContent).toContain("not connected");
    await click(
      rail.querySelector<HTMLButtonElement>('button[aria-label^="Chat with Amit-Laptop"]')!
    );
    expect(container.querySelector(".sa-route")!.textContent).toContain("NOT CONNECTED");
    expect(
      container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!.disabled
    ).toBe(true);
    // "Use in terminal" waits for Connect too.
    expect(
      container.querySelector<HTMLInputElement>(
        'input[aria-label="Use Amit-Laptop in the terminal"]'
      )!.disabled
    ).toBe(true);
    await click(buttonByText("Connect"));
    expect(svc.connectHost).toHaveBeenCalledWith("h2");
    expect(container.querySelector(".sa-route")!.textContent).toContain("LIVE");
    expect(rail.textContent).toContain("Office-PCnot connected");
  });

  it("says before joining that the connected PC will be disconnected", async () => {
    await openReceive();
    await openJoinBox();
    expect(text()).toContain("One PC is connected at a time: joining disconnects Office-PC.");
  });

  it("keeps New chat as a button beside Pop out, not in a menu", async () => {
    desktop.tauri = true;
    await openReceive();
    const head = container.querySelector(".sa-chat-head")!;
    const labels = [...head.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(labels).toContain("New chat");
    expect(labels).toContain("Pop out");
    // Empty conversation: nothing to start over yet.
    expect(buttonByText("New chat")!.disabled).toBe(true);
  });

  it("writes to the person on a joined PC, and shows their new messages", async () => {
    const from = (id: string, who: "host" | "pc", body: string, at: string) => ({
      id,
      from: who,
      text: body,
      at,
    });
    const hello = from("m1", "host", "Hi, need anything?", "2026-11-30T10:00:00.000Z");
    svc.listHosts.mockResolvedValue({ ok: true, value: [office({ messages: [hello] }), laptop] });
    svc.refreshHostMessages.mockResolvedValue({
      ok: true,
      value: [office({ messages: [hello] }), laptop],
    });
    await openReceive();
    // One unread message from Office-PC's owner, on its row and on the Messages tab.
    expect(container.querySelector(".sa-host .sa-unread-pill")?.textContent).toBe("1");
    await click(buttonByText(/^Messages/));
    expect(svc.refreshHostMessages).toHaveBeenCalledWith("h1");
    expect(text()).toContain("Hi, need anything?");
    expect(container.querySelector(".sa-unread-pill")).toBeNull();

    const reply = from("m2", "pc", "Can I use opus?", "2026-11-30T10:01:00.000Z");
    svc.sendHostMessage.mockResolvedValue({
      ok: true,
      value: [office({ messages: [hello, reply] }), laptop],
    });
    const box = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Message to Office-PC"]'
    )!;
    await type(box, "Can I use opus?");
    await click(container.querySelector(".sa-peer .sa-composer .btn-primary") ?? undefined);
    expect(svc.sendHostMessage).toHaveBeenCalledWith("h1", "Can I use opus?");
    expect(text()).toContain("Can I use opus?");
    expect(box.value).toBe("");
    // The agent chat is still there behind the AI agent tab.
    await click(buttonByText(/^Chats*with its AI agent/));
    expect(container.querySelector("#sa-chat-title")!.textContent).toBe("Office-PC");
  });

  it("renames a joined PC from the chat's menu; Escape cancels", async () => {
    svc.renameHost.mockResolvedValue({
      ok: true,
      value: [office({ name: "Work desk" }), laptop],
    });
    await openReceive();
    await openMenu("More chat actions");
    await click(buttonByText("Rename…"));
    const field = container.querySelector<HTMLInputElement>('input[aria-label="PC name"]')!;
    expect(field.value).toBe("Office-PC");
    expect(field.placeholder).toBe("Office-PC");
    // Escape leaves it as it was.
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('input[aria-label="PC name"]')).toBeNull();
    expect(svc.renameHost).not.toHaveBeenCalled();

    await openMenu("More chat actions");
    await click(buttonByText("Rename…"));
    const again = container.querySelector<HTMLInputElement>('input[aria-label="PC name"]')!;
    await type(again, "Work desk");
    await click(container.querySelector('button[aria-label="Save name"]')!);
    expect(svc.renameHost).toHaveBeenCalledWith("h1", "Work desk");
    expect(container.querySelector("#sa-chat-title")!.textContent).toBe("Work desk");
    expect(container.querySelector('[aria-labelledby="sa-join-title"]')!.textContent).toContain(
      "Work desk"
    );
  });

  it("leaves a PC only after a second click, from the chat's menu", async () => {
    await openReceive();
    await click(
      container.querySelector<HTMLButtonElement>('button[aria-label="Chat with Amit-Laptop"]')!
    );
    await openMenu("More chat actions");
    await click(container.querySelector('button[aria-label="Leave Amit-Laptop"]')!);
    expect(svc.leaveHost).not.toHaveBeenCalled();
    expect(text()).toContain("Confirm leave");
    await click(container.querySelector('button[aria-label="Confirm leaving Amit-Laptop"]')!);
    expect(svc.leaveHost).toHaveBeenCalledWith("h2");
  });

  it("explains an unavailable service instead of showing an empty panel", async () => {
    svc.listHosts.mockResolvedValue({
      ok: false,
      error: { code: "unavailable", message: "Shared Agent is part of the desktop app." },
    });
    await openReceive();
    expect(container.querySelector("[role=alert]")!.textContent).toContain("desktop app");
  });

  describe("chat", () => {
    async function send(message: string) {
      await type(
        container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!,
        message
      );
      await click(buttonByText("Send"));
    }

    it("sends through the chosen PC and streams the answer", async () => {
      await openReceive();
      await send("hello");
      expect(svc.sendChat).toHaveBeenCalledWith(
        expect.objectContaining({
          hostId: "h1",
          agent: "claude",
          message: "hello",
          session: null,
        })
      );
      const chatId = svc.sendChat.mock.calls[0][0].chatId as string;
      expect(buttonByText("Stop")).toBeTruthy(); // busy until the answer ends

      await sendEvent(chatEvent(chatId, "route", { route: "shared", hostName: "Office-PC" }));
      await sendEvent(chatEvent(chatId, "session", { sessionId: "sess-1" }));
      await sendEvent(chatEvent(chatId, "tool", { name: "Read", detail: "a.ts" }));
      await sendEvent(chatEvent(chatId, "text", { text: "Hi there" }));
      await sendEvent(chatEvent(chatId, "text", { text: "More" }));
      await sendEvent(chatEvent(chatId, "end", { status: "completed", route: "shared" }));

      const log = container.querySelector(".sa-log")!;
      expect(log.textContent).toContain("hello");
      expect(log.textContent).toContain("Office-PC · Claude Code");
      expect(log.textContent).toContain("Hi there\n\nMore");
      expect(log.textContent).toContain("Read a.ts");
      expect(buttonByText("Send")).toBeTruthy();

      // The next message continues the same conversation on that host.
      await send("and then?");
      expect(svc.sendChat.mock.calls[1][0].session).toBe("sess-1");
    });

    it("shows the answer as it is written, then the whole block in its place", async () => {
      await openReceive();
      await send("hi");
      const chatId = svc.sendChat.mock.calls[0][0].chatId as string;
      // The answer bubble is there before the PC says anything.
      expect(container.querySelector(".sa-log .sa-typing")).toBeTruthy();
      await sendEvent(chatEvent(chatId, "delta", { text: "Hel" }));
      await sendEvent(chatEvent(chatId, "delta", { text: "lo wor" }));
      const log = container.querySelector(".sa-log")!;
      expect(log.textContent).toContain("Hello wor");
      expect(log.querySelector(".sa-caret")).toBeTruthy();
      await sendEvent(chatEvent(chatId, "text", { text: "Hello world" }));
      expect(log.textContent).toContain("Hello world");
      expect(log.textContent).not.toContain("Hello worHello");
      expect(log.querySelector(".sa-caret")).toBeNull();
    });

    it("shows a failure the PC reports", async () => {
      await openReceive();
      await send("hi");
      const chatId = svc.sendChat.mock.calls[0][0].chatId as string;
      await sendEvent(chatEvent(chatId, "end", { status: "failed", error: "It broke" }));
      const log = container.querySelector(".sa-log")!;
      expect(log.textContent).toContain("It broke");
      expect(log.querySelector(".sa-typing")).toBeNull(); // the empty answer bubble is gone
      expect(buttonByText("Send")).toBeTruthy();
    });

    it("ignores events for another chat", async () => {
      await openReceive();
      await send("hi");
      await sendEvent(chatEvent("someone-else", "text", { text: "LEAKED" }));
      expect(container.querySelector(".sa-log")!.textContent).not.toContain("LEAKED");
    });

    it("stops a running answer", async () => {
      await openReceive();
      await send("hi");
      const chatId = svc.sendChat.mock.calls[0][0].chatId as string;
      await click(buttonByText("Stop"));
      expect(svc.stopChat).toHaveBeenCalledWith(chatId);
      await sendEvent(chatEvent(chatId, "end", { status: "stopped", route: "shared" }));
      expect(container.querySelector(".sa-log")!.textContent).toContain("Stopped.");
    });

    it("reports a message the service refused, and frees the box", async () => {
      svc.sendChat.mockResolvedValue({
        ok: false,
        error: { code: "busy", message: "Already answering." },
      });
      await openReceive();
      await send("hi");
      expect(container.querySelector(".sa-log")!.textContent).toContain("Already answering.");
      expect(buttonByText("Send")).toBeTruthy();
    });

    it("is cleared by New chat, which also forgets the host session", async () => {
      await openReceive();
      await send("one");
      const chatId = svc.sendChat.mock.calls[0][0].chatId as string;
      await sendEvent(chatEvent(chatId, "session", { sessionId: "sess-1" }));
      await sendEvent(chatEvent(chatId, "end", { status: "completed" }));
      await openMenu("More chat actions");
      await click(buttonByText("New chat"));
      expect(container.querySelector(".sa-log")!.textContent).not.toContain("one");
      await send("fresh");
      expect(svc.sendChat.mock.calls[1][0].session).toBeNull();
    });

    it("does not send when the joined PC has no agent", async () => {
      svc.listHosts.mockResolvedValue({
        ok: true,
        value: [office({ agents: [{ id: "claude", name: "Claude Code", available: false }] })],
      });
      await openReceive();
      expect(
        container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!.disabled
      ).toBe(true);
      expect(container.querySelector(".sa-log")!.textContent).toContain("no agent to answer");
    });

    it("pops out into its own window with the conversation, and takes it back", async () => {
      desktop.tauri = true;
      await openReceive();
      await send("first");
      const chatId = svc.sendChat.mock.calls[0][0].chatId as string;
      const popOut = () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Pop out chat"]')!;
      expect(popOut().disabled).toBe(true); // not while an answer is coming in
      await sendEvent(chatEvent(chatId, "session", { sessionId: "sess-1" }));
      await sendEvent(chatEvent(chatId, "text", { text: "answer" }));
      await sendEvent(chatEvent(chatId, "end", { status: "completed" }));

      await click(popOut());
      const handed = chatWindow.popOutChat.mock.calls[0][0];
      expect(handed.hostId).toBe("h1");
      expect(handed.sessions).toEqual({ "h1:claude": "sess-1" });
      expect(handed.messages.map((m: { text: string }) => m.text)).toEqual(["first", "answer"]);

      // The window opened: the panel says where the chat went.
      await act(async () => chatWindow.closed?.(true));
      expect(text()).toContain("open in their own window");
      expect(container.querySelector('textarea[aria-label="Message"]')).toBeNull();

      // The window hands back a longer conversation when it closes.
      localStorage.setItem(
        "kai_shared_chat_handoff",
        JSON.stringify({
          ...handed,
          messages: [...handed.messages, { id: 99, kind: "you", text: "from the window" }],
        })
      );
      await act(async () => chatWindow.closed?.(false));
      expect(container.querySelector(".sa-log")!.textContent).toContain("from the window");
      await send("again");
      expect(svc.sendChat.mock.calls[1][0].session).toBe("sess-1");
    });

    it("pops the messages out too, and docks back on the messages", async () => {
      desktop.tauri = true;
      svc.refreshHostMessages.mockResolvedValue({ ok: true, value: [office(), laptop] });
      await openReceive();
      await click(buttonByText(/^Messages/));
      await click(
        container.querySelector<HTMLButtonElement>('button[aria-label="Pop out messages"]') ??
          undefined
      );
      const handed = chatWindow.popOutChat.mock.calls[0][0];
      expect(handed).toMatchObject({ hostId: "h1", view: "messages" });

      await act(async () => chatWindow.closed?.(true));
      expect(text()).toContain("open in their own window");
      expect(container.querySelector('textarea[aria-label="Message to Office-PC"]')).toBeNull();

      localStorage.setItem("kai_shared_chat_handoff", JSON.stringify(handed));
      await act(async () => chatWindow.closed?.(false));
      expect(container.querySelector('textarea[aria-label="Message to Office-PC"]')).not.toBeNull();
    });

    it("lets the service's exit end a chat in progress", async () => {
      await openReceive();
      await send("hi");
      await sendEvent({ event: "service_exit" });
      expect(container.querySelector(".sa-log")!.textContent).toContain("service stopped");
      expect(buttonByText("Send")).toBeTruthy();
    });
  });

  it("updates joined PCs when the service pushes new state", async () => {
    await openReceive();
    await sendEvent({
      event: "hosts",
      hosts: [office({ usage: { ...emptyUsage(), input: 99_999 } })],
    });
    expect(container.querySelector('[aria-labelledby="sa-join-title"]')!.textContent).toContain(
      "99,999"
    );
  });
});

describe("Share my agent", () => {
  async function openShare() {
    await mount();
    await click(buttonByText("Share my agent"));
    await flush();
  }

  it("is the first tab, and opens first", async () => {
    await mount();
    const tabs = [...container.querySelectorAll('[role="tab"]')].map((t) => t.textContent);
    expect(tabs).toEqual(["Share my agent", "Use a shared agent"]);
    expect(container.querySelector('[role="tab"][aria-selected="true"]')!.textContent).toBe(
      "Share my agent"
    );
  });

  it("starts off, checks the port, and starts sharing on it", async () => {
    svc.checkPort.mockResolvedValue({
      ok: true,
      value: { port: 8765, available: true, ours: false, message: "Port 8765 is free." },
    });
    svc.setSharing.mockResolvedValue({
      ok: true,
      value: shareStatus({
        enabled: true,
        listening: { port: 8765, urls: ["http://192.168.1.20:8765"] },
      }),
    });
    await openShare();
    expect(text()).toContain("Let PCs on your network chat with your agents");
    // Off: only the Start sharing line (with the port). Nothing else shows yet.
    expect(text()).not.toContain("Agents on this PC");
    expect(text()).not.toContain("Invite a PC");
    expect(buttonByText("Check port")).toBeUndefined();
    expect(container.querySelector<HTMLInputElement>("#sa-port")!.value).toBe("8765");
    await click(buttonByText("Start sharing"));
    expect(svc.checkPort).toHaveBeenCalledWith(8765);
    expect(svc.setSharing).toHaveBeenCalledWith(true, 8765);
    // On: the port box gives way to one status line with the address.
    expect(container.querySelector("#sa-port")).toBeNull();
    expect(container.querySelector(".sa-status")!.textContent).toContain("192.168.1.20:8765");
    expect(text()).toContain("Same networkhttp://192.168.1.20:8765");
    expect(text()).toContain("Agents on this PC");
    expect(text()).toContain("1 found · 1 shared");
    expect(text()).toContain("Invite a PC");
    expect(text()).toContain("Installed · 2.1.0");
    // An agent that is not installed is not listed at all.
    expect(text()).not.toContain("OpenCode");
    expect(container.querySelector('input[aria-label="Share OpenCode"]')).toBeNull();
  });

  it("lists the agents AI Providers finds, and only those", async () => {
    providers.list = [
      { id: "claude", name: "Claude Code", available: true, path: "/bin/claude", version: "2.1.0" },
      { id: "cursor", name: "Cursor", available: true, path: "/bin/cursor", version: "1.4.2" },
      { id: "custom:mine", name: "My CLI", available: true, path: "/bin/mine", version: null },
      { id: "gemini", name: "Gemini CLI", available: false, path: null, version: null },
    ];
    svc.getShareStatus.mockResolvedValue({
      ok: true,
      value: shareStatus({
        enabled: true,
        listening: { port: 8765, urls: ["http://192.168.1.20:8765"] },
        otherClis: [{ id: "agy", name: "Antigravity", reason: "No read-only mode." }],
      }),
    });
    await openShare();
    const card = container.querySelector('[aria-labelledby="sa-agents-title"]')!;
    expect(card.textContent).toContain("4 found · 1 shared");
    expect(card.textContent).toContain("Claude Code");
    expect(card.textContent).toContain("Antigravity");
    expect(card.textContent).toContain("No read-only mode.");
    expect(card.textContent).toContain("Cursor");
    expect(card.textContent).toContain("My CLI");
    // Not installed: not listed, even though AI Providers knows about it.
    expect(card.textContent).not.toContain("Gemini");
    expect(card.textContent).not.toContain("OpenCode");
    // Only shareable agents get a switch.
    expect(card.querySelectorAll('input[role="switch"]').length).toBe(1);
  });

  it("sets the model every PC uses with an agent, and refuses one that looks like a flag", async () => {
    const live = shareStatus({
      enabled: true,
      listening: { port: 8765, urls: ["http://192.168.1.20:8765"] },
    });
    svc.getShareStatus.mockResolvedValue({ ok: true, value: live });
    svc.setAgentModel.mockResolvedValue({ ok: true, value: live });
    await openShare();
    const input = container.querySelector<HTMLInputElement>(
      'input[aria-label="Claude Code model for shared PCs"]'
    )!;
    expect(input.placeholder).toBe("Default model");

    await type(input, "--yolo");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(svc.setAgentModel).not.toHaveBeenCalled();

    await type(input, "opus");
    await act(async () => input.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
    expect(svc.setAgentModel).toHaveBeenCalledWith("claude", "opus");
  });

  it("shows one main address and folds virtual adapters away", async () => {
    svc.getShareStatus.mockResolvedValue({
      ok: true,
      value: shareStatus({
        enabled: true,
        listening: {
          port: 8765,
          urls: ["http://192.168.110.37:8765", "http://172.25.32.1:8765"],
          addresses: [
            { url: "http://192.168.110.37:8765", adapter: "Wi-Fi", virtual: false },
            { url: "http://172.25.32.1:8765", adapter: "vEthernet (WSL)", virtual: true },
          ],
        },
      }),
    });
    await openShare();
    const addr = container.querySelector('[aria-label="Addresses PCs join through"]')!;
    expect(addr.textContent).toContain("http://192.168.110.37:8765");
    expect(addr.textContent).toContain("Wi-Fi");
    expect(addr.textContent).not.toContain("172.25.32.1");
    await click(buttonByText("1 other network adapter"));
    expect(addr.textContent).toContain("http://172.25.32.1:8765");
    expect(addr.textContent).toContain("vEthernet (WSL)");
    expect(addr.textContent).toContain("Virtual");
  });

  const on = shareStatus({
    enabled: true,
    listening: { port: 8765, urls: ["http://192.168.1.20:8765"] },
  });

  it("does not start on a port another program holds, and says why", async () => {
    svc.checkPort.mockResolvedValue({
      ok: true,
      value: {
        port: 9000,
        available: false,
        ours: false,
        message: "Port 9000 is already in use by another program. Choose another port.",
      },
    });
    await openShare();
    await type(container.querySelector<HTMLInputElement>("#sa-port")!, "9000");
    await click(buttonByText("Start sharing"));
    expect(svc.checkPort).toHaveBeenCalledWith(9000);
    expect(text()).toContain("Port 9000 is already in use by another program");
    expect(svc.setSharing).not.toHaveBeenCalled();
  });

  it("rejects a port outside 1024-65535 before asking the service", async () => {
    await openShare();
    await type(container.querySelector<HTMLInputElement>("#sa-port")!, "80");
    expect(text()).toContain("Use a port number from 1024 to 65535.");
    expect(buttonByText("Start sharing")!.disabled).toBe(true);
  });

  it("stops sharing and confirms the port was released", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    svc.setSharing.mockResolvedValue({ ok: true, value: shareStatus() });
    svc.checkPort.mockResolvedValue({
      ok: true,
      value: { port: 8765, available: true, ours: false, message: "Port 8765 is free." },
    });
    await openShare();
    await click(buttonByText("Stop sharing"));
    expect(svc.setSharing).toHaveBeenCalledWith(false);
    expect(svc.checkPort).toHaveBeenCalledWith(8765);
    expect(text()).toContain("Sharing stopped. Port 8765 was released.");
  });

  it("creates an invite that lasts until sharing is turned off", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    const link = `http://192.168.1.20:8765/join#${"u".repeat(43)}`;
    svc.createInvite.mockResolvedValue({
      ok: true,
      value: {
        share: {
          ...on,
          invites: [{ id: "i9", createdAt: "2026-01-01T00:00:00Z", expiresInSeconds: null }],
        },
        invite: { id: "i9", link, expiresInSeconds: null },
      },
    });
    await openShare();
    const select = container.querySelector<HTMLSelectElement>("#sa-expiry")!;
    expect([...select.options].map((o) => o.textContent)).toContain("Until I turn it off");
    await act(async () => {
      select.value = "0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(buttonByText("Generate link"));
    expect(svc.createInvite).toHaveBeenCalledWith(0);
    expect(text()).toContain("valid until you cancel it or stop sharing");
    expect(container.querySelector(".sa-countdown")).toBeNull();
  });

  it("explains that internet access off means same-network only", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    await openShare();
    expect(container.querySelector(".sa-internet-head")!.textContent).toContain("LAN only");
    expect(text()).toContain("only PCs on your own network (same Wi-Fi or LAN) can join");
  });

  it("creates an invite, shows the link once with a countdown, and can cancel it", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    const link = `http://192.168.1.20:8765/join#${"k".repeat(43)}`;
    svc.createInvite.mockResolvedValue({
      ok: true,
      value: {
        share: {
          ...on,
          invites: [{ id: "i1", createdAt: "2026-01-01T00:00:00Z", expiresInSeconds: 900 }],
        },
        invite: { id: "i1", link, expiresInSeconds: 900 },
      },
    });
    svc.cancelInvite.mockResolvedValue({ ok: true, value: on });
    await openShare();
    await click(buttonByText("Generate link"));
    expect(svc.createInvite).toHaveBeenCalledWith(15);
    expect(container.querySelector(".sa-invite-link")!.textContent).toBe(link);
    expect(text()).toMatch(/expires in 1[45]:\d\d/);
    await click(buttonByText("Cancel invite"));
    expect(svc.cancelInvite).toHaveBeenCalledWith("i1");
    expect(container.querySelector(".sa-invite-link")).toBeNull();
  });

  it("turns internet access on from a pasted tunnel address, and shows both links", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    const net = { ...on, publicUrl: "https://share.example.com" };
    svc.setPublicUrl.mockResolvedValue({ ok: true, value: net });
    await openShare();
    expect(text()).toContain("any HTTPS tunnel or reverse proxy at port 8765");

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Tunnel address"]')!;
    const type = (value: string) =>
      act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    await type("http://plain.example.com/path");
    expect(buttonByText("Use address")!.disabled).toBe(true);
    expect(text()).toContain("Use the tunnel's https address");
    await type("https://share.example.com");
    expect(text()).not.toContain("Use the tunnel's https address");
    await click(buttonByText("Use address"));
    expect(svc.setPublicUrl).toHaveBeenCalledWith("https://share.example.com");
    expect(container.querySelector(".sa-tunnel-url")!.textContent).toBe(
      "https://share.example.com"
    );
    expect(text()).toContain("Same network + internet");

    const key = "k".repeat(43);
    svc.createInvite.mockResolvedValue({
      ok: true,
      value: {
        share: {
          ...net,
          invites: [{ id: "i2", createdAt: "2026-01-01T00:00:00Z", expiresInSeconds: 900 }],
        },
        invite: {
          id: "i2",
          link: `http://192.168.1.20:8765/join#${key}`,
          internetLink: `https://share.example.com/join#${key}`,
          expiresInSeconds: 900,
        },
      },
    });
    await click(buttonByText("Generate link"));
    const links = [...container.querySelectorAll(".sa-invite-link")].map((e) => e.textContent);
    expect(links).toEqual([
      `http://192.168.1.20:8765/join#${key}`,
      `https://share.example.com/join#${key}`,
    ]);

    svc.setPublicUrl.mockResolvedValue({
      ok: true,
      value: {
        ...on,
        invites: [{ id: "i2", createdAt: "2026-01-01T00:00:00Z", expiresInSeconds: 900 }],
      },
    });
    await click(buttonByText("Turn off"));
    expect(svc.setPublicUrl).toHaveBeenLastCalledWith(null);
    expect(container.querySelectorAll(".sa-invite-link")).toHaveLength(1);
  });

  it("lists joined PCs with their usage, and disconnects or removes them", async () => {
    const devices: ShareDevice[] = [
      {
        id: "d1",
        name: "Amit-Laptop",
        address: "192.168.1.34",
        state: "connected",
        lastSeen: new Date().toISOString(),
        activeRunId: null,
        usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, runs: 2, costUsd: 0 },
        grants: defaultGrants(),
      },
      {
        id: "d2",
        name: "Sita-Desktop",
        address: "192.168.1.41",
        state: "disconnected",
        lastSeen: new Date().toISOString(),
        activeRunId: null,
        usage: emptyUsage(),
        grants: defaultGrants(),
      },
    ];
    svc.getShareStatus.mockResolvedValue({ ok: true, value: { ...on, devices } });
    svc.disconnectDevice.mockResolvedValue({ ok: true, value: { ...on, devices } });
    svc.removeDevice.mockResolvedValue({ ok: true, value: on });
    await openShare();
    const rail = container.querySelector('[aria-labelledby="sa-pcs-title"]')!;
    expect(rail.textContent).toContain("Amit-Laptop");
    expect(rail.querySelector<HTMLElement>(".sa-tokens")!.textContent).toBe("1k tokens");
    expect(rail.textContent).toContain("Manage Amit-Laptop");
    // The selected PC's header says how many requests it made.
    expect(container.querySelector(".sa-chat-sub")!.textContent).toContain("2 requests");
    // Disconnect and Remove live in the selected PC's "⋯" menu.
    expect(buttonByText("Disconnect")).toBeUndefined();
    await openMenu("More for Amit-Laptop");
    await click(buttonByText("Disconnect"));
    expect(svc.disconnectDevice).toHaveBeenCalledWith("d1");
    // A disconnected PC can only be removed, and Remove asks twice.
    await openDevice("Sita-Desktop");
    await openMenu("More for Sita-Desktop");
    expect(buttonByText("Disconnect")).toBeUndefined();
    await click(buttonByText("Remove…"));
    expect(svc.removeDevice).not.toHaveBeenCalled();
    await click(buttonByText("Confirm remove"));
    expect(svc.removeDevice).toHaveBeenCalledWith("d2");
  });

  it("renames a connected PC and still shows the name it gave itself", async () => {
    const amit: ShareDevice = {
      id: "d1",
      name: "Amit-Laptop",
      pcName: "Amit-Laptop",
      address: "192.168.1.34",
      state: "connected",
      lastSeen: new Date().toISOString(),
      activeRunId: null,
      usage: emptyUsage(),
      grants: defaultGrants(),
    };
    const on = shareStatus({ enabled: true, devices: [amit] });
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    svc.renameDevice.mockResolvedValue({
      ok: true,
      value: { ...on, devices: [{ ...amit, name: "Amit's work laptop" }] },
    });
    await openShare();
    await openMenu("More for Amit-Laptop");
    await click(buttonByText("Rename…"));
    const field = container.querySelector<HTMLInputElement>('input[aria-label="PC name"]')!;
    await type(field, "Amit's work laptop");
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    await flush();
    expect(svc.renameDevice).toHaveBeenCalledWith("d1", "Amit's work laptop");
    expect(container.querySelector("#sa-pc-title")!.textContent).toBe("Amit's work laptop");
    expect(container.querySelector(".sa-chat-sub")!.textContent).toContain("Amit-Laptop ·");
  });

  it("offers to clear every disconnected PC at once", async () => {
    const gone = (id: string, name: string): ShareDevice => ({
      id,
      name,
      address: "192.168.1.50",
      state: "disconnected",
      lastSeen: new Date().toISOString(),
      activeRunId: null,
      usage: emptyUsage(),
      grants: defaultGrants(),
    });
    const devices = [gone("d1", "Old-1"), gone("d2", "Old-2")];
    svc.getShareStatus.mockResolvedValue({ ok: true, value: { ...on, devices } });
    svc.removeDevice.mockResolvedValue({ ok: true, value: on });
    await openShare();
    await click(buttonByText("Clear"));
    expect(svc.removeDevice).not.toHaveBeenCalled();
    await click(buttonByText("Confirm"));
    expect(svc.removeDevice).toHaveBeenCalledWith("d1");
    expect(svc.removeDevice).toHaveBeenCalledWith("d2");
  });

  it("names each access request plainly, and blocks Allow when it can't work", async () => {
    const asking = (): ShareDevice => ({
      id: "d1",
      name: "Amit-Laptop",
      address: "192.168.1.34",
      state: "connected",
      lastSeen: new Date().toISOString(),
      activeRunId: null,
      usage: emptyUsage(),
      grants: defaultGrants(),
      requests: [
        {
          id: "q1",
          kind: "terminal",
          status: "pending",
          createdAt: new Date().toISOString(),
        },
        {
          id: "q2",
          kind: "model",
          agent: "claude",
          model: "opus",
          note: "for a big refactor",
          status: "pending",
          createdAt: new Date().toISOString(),
        },
        {
          id: "q3",
          kind: "agent",
          agent: "opencode",
          status: "pending",
          createdAt: new Date().toISOString(),
        },
      ],
    });
    svc.getShareStatus.mockResolvedValue({ ok: true, value: { ...on, devices: [asking()] } });
    svc.decideRequest.mockResolvedValue({
      ok: true,
      value: { ...on, devices: [{ ...asking(), requests: asking().requests!.slice(1) }] },
    });
    await openShare();
    // The tab and the PC's row count requests, in words.
    expect(container.querySelector("#sa-tab-pcs")!.textContent).toContain("3 requests");
    expect(text()).not.toMatch(/\basks?\b(?! for more)/);
    const card = () => container.querySelector('[aria-labelledby="sa-req-title"]')!;
    const titles = [...card().querySelectorAll(".sa-req-title b")].map((b) => b.textContent);
    expect(titles).toEqual([
      "Use your agents from its terminal",
      "Use Claude Code with the opus model",
      "Use OpenCode",
    ]);
    expect(card().textContent).toContain("“for a big refactor”");
    expect(card().textContent).toContain("Runs are billed to your account");
    // OpenCode is not installed here: Allow can't work, and says why. Deny still can.
    const rows = [...card().querySelectorAll(".sa-ask")];
    const allowOf = (row: Element) =>
      [...row.querySelectorAll("button")].find((b) => b.textContent === "Allow")!;
    expect(allowOf(rows[2]).disabled).toBe(true);
    expect(rows[2].textContent).toContain("OpenCode isn't installed on this PC.");
    await click(allowOf(rows[0]));
    expect(svc.decideRequest).toHaveBeenCalledWith("d1", "q1", true);
    expect(card().textContent).toContain("Allowed: Use your agents from its terminal");
  });

  it("warns when Windows Firewall may block other PCs, and adds the rule on request", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    svc.getFirewallStatus.mockResolvedValueOnce({
      ok: true,
      value: { supported: true, port: 8765, allowed: false, message: "May block." },
    });
    svc.allowFirewall.mockResolvedValue({
      ok: true,
      value: { supported: true, port: 8765, allowed: true, message: "Allowed." },
    });
    await openShare();
    expect(container.textContent).toContain("Other PCs may not be able to connect.");
    await click(buttonByText("Allow on my network"));
    expect(svc.allowFirewall).toHaveBeenCalled();
    expect(container.textContent).toContain("Windows Firewall allows PCs on your network");
  });

  const amit = (over: Partial<ShareDevice> = {}): ShareDevice => ({
    id: "d1",
    name: "Amit-Laptop",
    address: "192.168.1.34",
    state: "connected",
    lastSeen: new Date().toISOString(),
    activeRunId: null,
    usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, runs: 2, costUsd: 0.05 },
    grants: defaultGrants(),
    ...over,
  });

  /** Selects a PC in the Connected PCs list (its Agent settings show beside it). */
  const openDevice = (name: string) =>
    click(
      container.querySelector(
        `[aria-labelledby="sa-pcs-title"] .sa-host-select[aria-label^="${name}"]`
      ) ?? undefined
    );

  it("edits each agent's own settings for one PC", async () => {
    svc.getShareStatus.mockResolvedValue({
      ok: true,
      value: {
        ...on,
        devices: [amit({ today: { claude: { tokens: 12_400, lastHour: 3 } } })],
      },
    });
    svc.setDeviceGrants.mockResolvedValue({ ok: true, value: { ...on, devices: [amit()] } });
    await openShare();
    await openDevice("Amit-Laptop");
    const panel = container.querySelector('[aria-label="Agent settings for Amit-Laptop"]')!;
    expect(panel).not.toBeNull();
    expect(panel.textContent).not.toContain("Copy settings");

    // OpenCode is not installed here: it is not offered for this PC at all.
    expect(panel.querySelector('input[aria-label="Allow OpenCode"]')).toBeNull();

    await click(buttonByText(/^Claude Code/));
    // There is no per-task time limit to set: the saved one is kept as it is.
    expect(panel.querySelector('input[aria-label="Claude Code time limit in minutes"]')).toBeNull();
    expect(panel.textContent).not.toContain("min per task");
    expect(panel.textContent).toContain("Today: 12k tokens · 3 requests in the last hour");

    // A bad value is caught before anything is sent, inside that agent's card.
    const perHour = panel.querySelector<HTMLInputElement>(
      'input[aria-label="Claude Code requests per hour"]'
    )!;
    await type(perHour, "0");
    await click(buttonByText("Save"));
    expect(svc.setDeviceGrants).not.toHaveBeenCalled();
    expect(panel.textContent).toContain("Use 1 to");

    await type(
      panel.querySelector<HTMLInputElement>('input[aria-label="Claude Code model"]')!,
      "haiku"
    );
    await type(
      panel.querySelector<HTMLInputElement>('input[aria-label="Claude Code daily token limit"]')!,
      "50000"
    );
    await type(
      panel.querySelector<HTMLInputElement>('input[aria-label="Claude Code requests per hour"]')!,
      "20"
    );
    // Use in terminal is a PC-wide switch, on by default.
    const term = panel.querySelector<HTMLInputElement>(
      'input[aria-label="Allow use in terminal"]'
    )!;
    expect(term.checked).toBe(true);
    await click(term);
    expect(panel.textContent).toContain("can only chat in its Shared Agent panel");
    expect(panel.textContent).toContain("Unsaved changes");
    await click(buttonByText("Save"));
    expect(svc.setDeviceGrants).toHaveBeenCalledWith("d1", {
      agents: { claude: true, opencode: true },
      models: { claude: "haiku" },
      maxMinutes: 10,
      terminal: false,
      limits: {
        claude: { maxMinutes: 10, dailyTokens: 50_000, perHour: 20 },
        opencode: { maxMinutes: 10, dailyTokens: null, perHour: null },
      },
    });
    // Saved: the settings start again from what was saved.
    expect(text()).not.toContain("Unsaved changes");
  });

  it("treats an agent switched off on this PC as off for every PC", async () => {
    const agents = on.agents.map((a) => (a.id === "claude" ? { ...a, enabled: false } : a));
    svc.getShareStatus.mockResolvedValue({
      ok: true,
      value: { ...on, agents, devices: [amit()] },
    });
    await openShare();
    await openDevice("Amit-Laptop");
    const panel = container.querySelector('[aria-label="Agent settings for Amit-Laptop"]')!;
    const allow = panel.querySelector<HTMLInputElement>('input[aria-label="Allow Claude Code"]')!;
    expect(allow.disabled).toBe(true);
    expect(allow.checked).toBe(false);
    expect(panel.textContent).toContain("Off for every PC");
  });

  it("can reset a PC's agent settings to the defaults", async () => {
    const custom = amit({
      grants: {
        ...defaultGrants(),
        models: { claude: "opus" },
        limits: { claude: { maxMinutes: 30, dailyTokens: 5000, perHour: 2 } },
      },
    });
    svc.getShareStatus.mockResolvedValue({ ok: true, value: { ...on, devices: [custom] } });
    svc.setDeviceGrants.mockResolvedValue({ ok: true, value: { ...on, devices: [amit()] } });
    await openShare();
    await openDevice("Amit-Laptop");
    expect(text()).toContain("opus · 5k tokens/day · 2 requests/hour");
    await click(buttonByText("Reset to defaults"));
    expect(text()).toContain("default model · no daily limit");
    await click(buttonByText("Save"));
    expect(svc.setDeviceGrants.mock.calls[0][1].limits.claude).toEqual({
      maxMinutes: 10,
      dailyTokens: null,
      perHour: null,
    });
  });

  it("shows a PC's usage per agent and its recent tasks", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: { ...on, devices: [amit()] } });
    const history: DeviceHistory = {
      deviceId: "d1",
      usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, runs: 2, costUsd: 0.05 },
      byAgent: {
        claude: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, runs: 2, costUsd: 0.05 },
      },
      lastUsedAt: new Date().toISOString(),
      tasks: [
        {
          id: "t2",
          agent: "claude",
          model: "haiku",
          title: "why does this deadlock?",
          status: "failed",
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          durationS: 125,
          tokens: { input: 400, output: 0, cacheRead: 0, cacheWrite: 0 },
          costUsd: 0,
          error: "boom",
        },
        {
          id: "t1",
          agent: "claude",
          model: "",
          title: "what is a mutex?",
          status: "completed",
          startedAt: new Date().toISOString(),
          endedAt: new Date().toISOString(),
          durationS: 4,
          tokens: { input: 500, output: 100, cacheRead: 0, cacheWrite: 0 },
          costUsd: 0.05,
          error: "",
        },
      ],
    };
    svc.getDeviceHistory.mockResolvedValue({ ok: true, value: history });
    await openShare();
    await openDevice("Amit-Laptop");
    await click(buttonByText(/^Usage/));
    await flush();
    expect(svc.getDeviceHistory).toHaveBeenCalledWith("d1");
    const panel = container.querySelector('[aria-label="Usage of Amit-Laptop"]')!;
    expect(panel.textContent).toContain("2 requests · 1,000 tokens · $0.05");
    // Only the totals: no per-task history (titles, status, per-task tokens).
    expect(panel.querySelector('[aria-label="Recent tasks"]')).toBeNull();
    expect(panel.textContent).not.toContain("why does this deadlock?");
    // Back to Agent settings from "Manage Amit-Laptop".
    await click(buttonByText(/^Agent settings/));
    expect(container.querySelector('[aria-label="Usage of Amit-Laptop"]')).toBeNull();
  });

  it("shows live runs and can stop one", async () => {
    svc.getShareStatus.mockResolvedValue({
      ok: true,
      value: {
        ...on,
        devices: [amit({ activeRunId: "r1" })],
        runs: [
          {
            id: "r1",
            deviceName: "Amit-Laptop",
            agent: "claude",
            startedAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
    });
    svc.stopHostRun.mockResolvedValue({ ok: true, value: on });
    await openShare();
    expect(container.querySelector('[aria-label="Live run"]')!.textContent).toContain(
      "Running claude"
    );
    await click(buttonByText("Stop"));
    expect(svc.stopHostRun).toHaveBeenCalledWith("r1");
  });

  it("warns when there is no network address for invite links", async () => {
    svc.getShareStatus.mockResolvedValue({
      ok: true,
      value: { ...on, listening: { port: 8765, urls: [] } },
    });
    await openShare();
    expect(container.querySelector("[role=alert]")!.textContent).toContain("Connect to a network");
  });

  it("refetches when the service reports a change", async () => {
    svc.getShareStatus.mockResolvedValue({ ok: true, value: on });
    await openShare();
    const before = svc.getShareStatus.mock.calls.length;
    vi.useFakeTimers();
    try {
      await sendEvent({ event: "share" });
      await act(async () => {
        vi.advanceTimersByTime(400);
      });
    } finally {
      vi.useRealTimers();
    }
    expect(svc.getShareStatus.mock.calls.length).toBeGreaterThan(before);
  });
});
