import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * SEC-04 / SEC2-08: app commands and core APIs are gated per window by Tauri's ACL.
 *
 * `build.rs` declares the app commands (`APP_COMMANDS`), which switches the ACL on for
 * them: a window may call a command only if its capability grants `allow-<command>`.
 * What each class of window may call is reviewed once, in `src-tauri/tests/window_policy.json`;
 * this test derives the expectations from the real `generate_handler!` list and fails on:
 *   - a registered command missing from the review (new commands must be reviewed);
 *   - drift between lib.rs, build.rs, the review and `capabilities/*.json`;
 *   - a command or core API granted to a window the review does not allow;
 *   - broad grants (`core:default`, any `*:default`, event emitting).
 * `tests/window_acl.rs` runs the same policy against Tauri's real ACL in the mock runtime.
 */
const TAURI = path.resolve(__dirname, "../../src-tauri");
const read = (rel: string) => fs.readFileSync(path.join(TAURI, rel), "utf8");
const permissionFor = (command: string) => `allow-${command.replace(/_/g, "-")}`;

interface WindowClassDef {
  capability: string | null;
  labels: string[];
  samples: string[];
}
interface Policy {
  windowClasses: Record<string, WindowClassDef>;
  core: Record<string, string[]>;
  commands: Record<string, string[]>;
}
const policy: Policy = JSON.parse(read("tests/window_policy.json"));

function handlerCommands(): string[] {
  const lib = read("src/lib.rs");
  const block = /generate_handler!\[([\s\S]*?)\]\)/.exec(lib);
  if (!block) throw new Error("generate_handler! block not found in lib.rs");
  return block[1]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split("::").pop() as string);
}

function manifestCommands(): string[] {
  const build = read("build.rs");
  const block = /const APP_COMMANDS: &\[&str\] = &\[([\s\S]*?)\];/.exec(build);
  if (!block) throw new Error("APP_COMMANDS not found in build.rs");
  return [...block[1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
}

function capability(file: string): {
  identifier: string;
  windows: string[];
  permissions: string[];
} {
  return JSON.parse(read(`capabilities/${file}`));
}

const capabilityFiles = () =>
  fs.readdirSync(path.join(TAURI, "capabilities")).filter((f) => f.endsWith(".json"));

/** The app-command permissions (`allow-*`, not the `core:*` plugin ones) a capability grants. */
const appPermissions = (permissions: string[]) => permissions.filter((p) => !p.includes(":"));
const corePermissions = (permissions: string[]) => permissions.filter((p) => p.includes(":"));

const classes = Object.entries(policy.windowClasses).filter(([, def]) => def.capability);

describe("app command ACL", () => {
  it("build.rs declares exactly the commands lib.rs registers", () => {
    const handlers = handlerCommands();
    const declared = manifestCommands();
    expect(new Set(handlers).size).toBe(handlers.length); // no duplicates
    expect([...declared].sort()).toEqual([...handlers].sort());
  });

  it("every registered command has been reviewed, and nothing stale is in the review", () => {
    const handlers = new Set(handlerCommands());
    const reviewed = new Set(Object.keys(policy.commands));
    expect(
      [...handlers].filter((c) => !reviewed.has(c)),
      "unreviewed commands"
    ).toEqual([]);
    expect(
      [...reviewed].filter((c) => !handlers.has(c)),
      "stale review entries"
    ).toEqual([]);
    for (const [command, allowed] of Object.entries(policy.commands)) {
      for (const cls of allowed) {
        expect(Object.keys(policy.windowClasses), `${command}: ${cls}`).toContain(cls);
      }
    }
  });

  it("every capability grants exactly the commands the review allows its windows", () => {
    for (const [cls, def] of classes) {
      const cap = capability(def.capability as string);
      expect(cap.windows, def.capability as string).toEqual(def.labels);
      const expected = Object.entries(policy.commands)
        .filter(([, allowed]) => allowed.includes(cls))
        .map(([command]) => permissionFor(command))
        .sort();
      expect(appPermissions(cap.permissions).sort(), def.capability as string).toEqual(expected);
    }
  });

  it("every capability grants exactly the reviewed core permissions, nothing broad", () => {
    for (const [cls, def] of classes) {
      const cap = capability(def.capability as string);
      const core = corePermissions(cap.permissions);
      expect([...core].sort(), def.capability as string).toEqual([...policy.core[cls]].sort());
      for (const p of core) {
        expect(p, `${def.capability}: ${p}`).not.toMatch(/(^|:)default$/);
        expect(p, `${def.capability}: ${p}`).not.toMatch(/^core:event:allow-emit/);
      }
    }
  });

  it("only the terminal windows hold the sensitive commands", () => {
    const sensitive = [
      "create_pty",
      "write_to_pty",
      "close_pty",
      "resize_pty",
      "pty_work_report",
      "pty_reattach_take",
      "quit_app",
      "open_terminal_window",
      "run_integration_rpc_cmd",
      "setup_agent_mcp_cmd",
      "check_ai_cli_path",
      "download_update_asset_cmd",
      "launch_update_installer_cmd",
      "open_project_in_editor",
      "read_clipboard_attachments_cmd",
      "run_git_action_cmd",
      "shared_agent_stop_cmd",
    ];
    for (const command of sensitive) {
      expect(policy.commands[command], command).toEqual(["terminal"]);
    }
    for (const file of ["music-pip.json", "shared-chat.json"]) {
      const granted = new Set(capability(file).permissions);
      for (const command of sensitive) {
        expect(granted.has(permissionFor(command)), `${file} must not grant ${command}`).toBe(
          false
        );
      }
    }
  });

  it("the music window gets only its player commands; the chat only its chat commands", () => {
    expect(appPermissions(capability("music-pip.json").permissions).sort()).toEqual(
      ["close_music_pip", "music_relay_url", "music_pip_event"].map(permissionFor).sort()
    );
    expect(appPermissions(capability("shared-chat.json").permissions).sort()).toEqual(
      ["shared_agent_request_cmd", "close_shared_chat_window"].map(permissionFor).sort()
    );
  });

  it("every window label belongs to exactly one capability, and every capability is reviewed", () => {
    const files = capabilityFiles();
    expect(files.sort()).toEqual(classes.map(([, def]) => def.capability as string).sort());
    const labels = files.flatMap((f) => capability(f).windows);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it("the backend's chat-window allowlist names only operations the chat window sends", () => {
    const rust = read("src/window_policy.rs");
    const block = /pub const SHARED_CHAT_OPS: &\[&str\] = &\[([\s\S]*?)\];/.exec(rust);
    if (!block) throw new Error("SHARED_CHAT_OPS not found");
    const ops = [...block[1].matchAll(/"([a-z_]+)"/g)].map((m) => m[1]).sort();
    expect(ops).toEqual(
      [
        "chat_send",
        "chat_stop",
        "host_connect",
        "host_message",
        "host_messages",
        "hosts_list",
      ].sort()
    );
  });
});
