import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostsClient } from "../core/sharedAgent/client";
import { emptyUsage } from "../core/sharedAgent/types";
import { MemorySecrets } from "./helpers/integrationsEnv";

/** One PC connected at a time: which joined PC is the connected one, kept in hosts.json. */
let dir: string;
let file: string;

const row = (id: string, connectedAt: string, connected = true) => ({
  id,
  name: id,
  origin: "http://192.168.1.20:8765",
  hostName: id,
  connectedAt,
  connected,
  usage: emptyUsage(),
  hostKey: "k".repeat(43),
  deviceId: `dev-${id}`,
});

const write = (data: unknown) => fs.writeFileSync(file, JSON.stringify(data));
const client = () => new HostsClient({ secrets: new MemorySecrets(), file });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "kai-active-host-"));
  file = path.join(dir, "hosts.json");
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("the connected joined PC", () => {
  it("is the most recently joined one in a file from before this rule", () => {
    write({
      version: 1,
      hosts: [row("old", "2026-01-01T00:00:00Z"), row("new", "2026-03-01T00:00:00Z")],
    });
    expect(client().activeId()).toBe("new");
  });

  it("is never a PC that removed this one", () => {
    write({
      version: 1,
      hosts: [row("gone", "2026-03-01T00:00:00Z", false), row("ok", "2026-01-01T00:00:00Z")],
    });
    expect(client().activeId()).toBe("ok");
    write({ version: 1, active: "gone", hosts: [row("gone", "2026-03-01T00:00:00Z", false)] });
    expect(client().activeId()).toBeNull();
  });

  it("switches, is saved, and refuses a PC that removed this one", () => {
    write({
      version: 1,
      hosts: [
        row("a", "2026-01-01T00:00:00Z"),
        row("b", "2026-02-01T00:00:00Z"),
        row("gone", "2026-01-01T00:00:00Z", false),
      ],
    });
    const c = client();
    c.setActive("a");
    expect(client().activeId()).toBe("a"); // a fresh reader sees it: it is in the file
    expect(() => c.setActive("gone")).toThrow(/removed this PC/);
    expect(() => c.setActive("nope")).toThrow(/not in your list/);
    c.setActive(null);
    expect(client().activeId()).toBeNull();
  });

  it("is cleared when that PC is left", async () => {
    write({ version: 1, active: "a", hosts: [row("a", "2026-01-01T00:00:00Z")] });
    const c = new HostsClient({
      secrets: new MemorySecrets(),
      file,
      // The host is not there: leaving still forgets it here.
      fetchImpl: async () => {
        throw new Error("offline");
      },
    });
    await c.leave("a");
    expect(c.activeId()).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, "utf8")).active).toBeNull();
  });
});
