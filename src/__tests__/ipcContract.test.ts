/**
 * IPC contract between the webview and the Rust backend (ARCH2-04).
 *
 * The source of truth is the command registration in src-tauri/src/lib.rs
 * (`tauri::generate_handler![...]`), parsed by scripts/ipc-contract.mjs; no list of command
 * names is kept here. The first block checks the real repository; the rest prove the check
 * catches each kind of break (a frontend call to a command that does not exist, a command
 * removed from the backend, a misspelt argument, ...), so a passing first block means something.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  camelCase,
  checkContract,
  frontendCalls,
  loadContractInputs,
  loadUninvokedByDesign,
  registeredCommands,
  rustCommands,
} from "../../scripts/ipc-contract.mjs";

const ROOT = path.resolve(__dirname, "../..");

type Inputs = ReturnType<typeof loadContractInputs>;

describe("IPC contract of this repository", () => {
  let inputs: Inputs;
  beforeAll(() => {
    inputs = loadContractInputs(ROOT);
  });

  it("holds: every call names a registered command with the right arguments", () => {
    const violations = checkContract({ ...inputs, uninvokedByDesign: loadUninvokedByDesign(ROOT) });
    expect(violations).toEqual([]);
  });

  it("reads the same command list the ACL is built from (build.rs APP_COMMANDS)", () => {
    const buildRs = fs.readFileSync(path.join(ROOT, "src-tauri/build.rs"), "utf8");
    const block = /APP_COMMANDS[^=]*=\s*&\[([\s\S]*?)\];/.exec(buildRs);
    expect(block, "APP_COMMANDS not found in build.rs").not.toBeNull();
    const declared = [...block![1].matchAll(/"([a-z0-9_]+)"/g)].map((m) => m[1]);
    expect([...inputs.registered].sort()).toEqual([...declared].sort());
  });

  it("finds a meaningful number of calls (the scan did not silently come up empty)", () => {
    expect(inputs.registered.length).toBeGreaterThan(50);
    expect(inputs.calls.length).toBeGreaterThan(50);
    // The call sites that are not plain `invoke("x")`: a wrapper with arguments, a wrapper
    // without, and an `import(...).then(({ invoke }) => invoke("x"))`.
    const where = (command: string) => inputs.calls.filter((c) => c.command === command);
    expect(where("open_terminal_window")[0]?.file).toBe("src/services/terminalWindows.ts");
    expect(where("open_terminal_window")[0]?.keys).toEqual(["seed", "adopt", "x", "y"]);
    expect(where("open_shared_chat_window")[0]?.file).toBe("src/services/sharedChatWindow.ts");
    expect(where("call_watch_set_enabled")[0]?.file).toBe("src/hooks/useCallPause.ts");
  });

  it("knows each command's parameters, leaving out the ones Tauri injects", () => {
    const openWindow = inputs.commands.get("open_terminal_window");
    expect(openWindow?.params.map((p) => p.name)).toEqual(["seed", "adopt", "x", "y"]);
    expect(openWindow?.params.every((p) => p.optional)).toBe(true);
    const write = inputs.commands.get("write_to_pty");
    expect(write?.params.some((p) => /State|AppHandle|Window/.test(p.type))).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Regression tests: the check must fail on each kind of break.
// ---------------------------------------------------------------------------------------------

const LIB_RS = `
#[tauri::command]
fn create_pty(state: State<'_, PtyManager>, options: PtyCreateOptions) -> Result<String, E> { todo!() }

#[tauri::command]
async fn write_to_pty(app: tauri::AppHandle, id: String, data: String, echo_hint: Option<bool>) {}

#[tauri::command(rename_all = "snake_case")]
fn set_flag(flag_name: String) {}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            create_pty,
            write_to_pty, // a trailing comment
            set_flag,
        ])
        .run(ctx);
}
`;

const GOOD_FRONTEND = `
import { invoke } from "@tauri-apps/api/core";
export const create = (o: unknown) => invoke<string>("create_pty", { options: o });
export const write = (id: string, data: string) => invoke("write_to_pty", { id, data, echoHint: true });
export const flag = () => invoke("set_flag", { flag_name: "x" });
`;

function contractFor(frontend: string, libRs = LIB_RS, file = "src/services/fixture.ts") {
  const registered = registeredCommands(libRs);
  const commands = rustCommands([{ file: "src-tauri/src/lib.rs", text: libRs }]);
  const { calls, dynamic } = frontendCalls(file, frontend);
  return checkContract({ registered, commands, calls, dynamic });
}

describe("IPC contract check: catches each kind of break", () => {
  it("passes a correct fixture", () => {
    expect(contractFor(GOOD_FRONTEND)).toEqual([]);
  });

  it("parses generate_handler! with comments, paths and a trailing comma", () => {
    expect(registeredCommands(LIB_RS)).toEqual(["create_pty", "write_to_pty", "set_flag"]);
    expect(registeredCommands("generate_handler![a::b::cmd_one, cmd_two]")).toEqual([
      "cmd_one",
      "cmd_two",
    ]);
  });

  it("fails when the frontend invokes a command that does not exist", () => {
    const violations = contractFor(`${GOOD_FRONTEND}\ninvoke("not_a_command", {});\n`);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatch(/invoke\("not_a_command"\) names no registered command/);
    expect(violations[0]).toMatch(/^src\/services\/fixture\.ts:\d+:/);
  });

  it("fails when a command the frontend uses is removed from the backend", () => {
    const removed = LIB_RS.replace("write_to_pty, // a trailing comment", "");
    const violations = contractFor(GOOD_FRONTEND, removed);
    expect(
      violations.some((v) => v.includes(`invoke("write_to_pty") names no registered command`))
    ).toBe(true);
  });

  it("fails when a command is registered but has no #[tauri::command] function", () => {
    const orphan = LIB_RS.replace("set_flag,\n", "set_flag,\n            ghost_cmd,\n");
    const violations = contractFor(`${GOOD_FRONTEND}\ninvoke("ghost_cmd");\n`, orphan);
    expect(violations).toEqual([
      expect.stringMatching(
        /ghost_cmd is registered in generate_handler! but no #\[tauri::command\] fn/
      ),
    ]);
  });

  it("fails on a misspelt argument (Tauri would drop it silently)", () => {
    const typo = GOOD_FRONTEND.replace("echoHint: true", "echo_hint: true");
    const violations = contractFor(typo);
    expect(violations).toEqual([
      expect.stringMatching(/sends "echo_hint", which is not a parameter of .* fn write_to_pty/),
    ]);
  });

  it("fails when a required argument is not sent", () => {
    const missing = GOOD_FRONTEND.replace("{ id, data, echoHint: true }", "{ id }");
    expect(contractFor(missing)).toEqual([expect.stringMatching(/does not send required "data"/)]);
  });

  it('follows rename_all = "snake_case"', () => {
    const camel = GOOD_FRONTEND.replace("flag_name:", "flagName:");
    expect(contractFor(camel)).toEqual([
      expect.stringMatching(/sends "flagName"/),
      expect.stringMatching(/does not send required "flag_name"/),
    ]);
  });

  it("fails on a registered command nothing invokes, unless listed with a reason", () => {
    const withoutFlag = GOOD_FRONTEND.replace(/export const flag[^\n]*\n/, "");
    const registered = registeredCommands(LIB_RS);
    const commands = rustCommands([{ file: "lib.rs", text: LIB_RS }]);
    const { calls, dynamic } = frontendCalls("f.ts", withoutFlag);
    expect(checkContract({ registered, commands, calls, dynamic })).toEqual([
      expect.stringMatching(/set_flag is registered .* but no frontend code invokes it/),
    ]);
    const listed = { set_flag: "kept for a reason" };
    expect(
      checkContract({ registered, commands, calls, dynamic, uninvokedByDesign: listed })
    ).toEqual([]);
    // A stale entry fails too, so the list cannot grow into a blanket exemption.
    const stale = { create_pty: "it is invoked", gone_cmd: "not registered", set_flag: " " };
    const violations = checkContract({
      registered,
      commands,
      calls,
      dynamic,
      uninvokedByDesign: stale,
    });
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/create_pty is listed .* but the frontend invokes it/),
        expect.stringMatching(/gone_cmd is listed .* but is not registered/),
        expect.stringMatching(/set_flag is listed .* without a reason/),
      ])
    );
  });

  it("fails on a dynamic command name that does not say what it can be", () => {
    const dynamic = `${GOOD_FRONTEND}\nexport const run = (which: string) => invoke(which);\n`;
    expect(contractFor(dynamic)).toEqual([
      expect.stringMatching(/neither a string literal nor listed in an "\/\/ ipc-commands/),
    ]);
  });

  it("does not accept an exported wrapper (its calls in other files would go unseen)", () => {
    const exportedFn = `${GOOD_FRONTEND}
export function call(command: string) { return invoke(command); }
`;
    const exportedLater = `${GOOD_FRONTEND}
const call = (command: string) => invoke(command);
export { call };
`;
    for (const source of [exportedFn, exportedLater]) {
      expect(contractFor(source)).toEqual([expect.stringMatching(/neither a string literal/)]);
    }
  });

  it("checks the names an `// ipc-commands:` comment lists", () => {
    const annotated = (names: string) =>
      `${GOOD_FRONTEND}\nexport function run(which: string) {\n  // ipc-commands: ${names}\n  return invoke(which as never);\n}\n`;
    expect(contractFor(annotated("create_pty, set_flag"))).toEqual([]);
    expect(contractFor(annotated("create_pty, not_a_command"))).toEqual([
      expect.stringMatching(/invoke\("not_a_command"\) names no registered command/),
    ]);
  });

  it("reads calls through a local wrapper function, with and without arguments", () => {
    const wrapped = `
      async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<T>(command, args);
      }
      async function bare(cmd: string) { const { invoke } = await import("@tauri-apps/api/core"); await invoke(cmd); }
      export const a = () => call("create_pty", { options: {} });
      export const b = () => call("write_to_pty", { id: "1", dta: "x" });
      export const c = () => bare("set_flag");
      export const d = () => call("nope_cmd");
    `;
    const violations = contractFor(wrapped);
    expect(violations).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/write_to_pty"\) sends "dta"/),
        expect.stringMatching(/write_to_pty"\) does not send required "data"/),
        expect.stringMatching(/set_flag"\) does not send required "flag_name"/),
        expect.stringMatching(/invoke\("nope_cmd"\) names no registered command/),
      ])
    );
    expect(violations).toHaveLength(4);
  });

  it("does not check the payload it cannot see (a variable, a spread)", () => {
    const opaque = GOOD_FRONTEND.replace("{ id, data, echoHint: true }", "{ ...payload }");
    expect(contractFor(opaque)).toEqual([]);
  });

  it("converts snake_case parameters to Tauri's camelCase keys", () => {
    expect(camelCase("echo_hint")).toBe("echoHint");
    expect(camelCase("a_b_c")).toBe("aBC");
    expect(camelCase("x")).toBe("x");
    expect(camelCase("tab_2")).toBe("tab2");
  });
});

describe("IPC contract check: reads a repository from disk", () => {
  let root: string;
  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "kai-ipc-contract-"));
    fs.mkdirSync(path.join(root, "src-tauri/src"), { recursive: true });
    fs.mkdirSync(path.join(root, "src/services"), { recursive: true });
    fs.mkdirSync(path.join(root, "src/__tests__"), { recursive: true });
    fs.writeFileSync(path.join(root, "src-tauri/src/lib.rs"), LIB_RS);
    fs.writeFileSync(path.join(root, "src/services/pty.ts"), GOOD_FRONTEND);
    // A test file's invoke calls are not part of the app.
    fs.writeFileSync(path.join(root, "src/__tests__/x.test.ts"), `invoke("only_in_a_test");`);
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("passes, then fails once an invalid command is added to a frontend file", () => {
    expect(checkContract(loadContractInputs(root))).toEqual([]);
    fs.writeFileSync(
      path.join(root, "src/services/broken.tsx"),
      `import { invoke } from "@tauri-apps/api/core";\nexport const X = () => <button onClick={() => invoke("delete_everything")} />;\n`
    );
    expect(checkContract(loadContractInputs(root))).toEqual([
      expect.stringMatching(
        /^src\/services\/broken\.tsx:2: invoke\("delete_everything"\) names no registered command/
      ),
    ]);
  });
});
