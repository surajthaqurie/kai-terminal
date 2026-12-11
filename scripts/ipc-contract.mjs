#!/usr/bin/env node
/**
 * The IPC contract between the webview and the Rust backend (ARCH2-04).
 *
 *   node scripts/ipc-contract.mjs          # prints the contract, exits 1 on any violation
 *
 * Source of truth: the commands the app REGISTERS, read from `tauri::generate_handler![...]` in
 * src-tauri/src/lib.rs (the list the compiled app answers). build.rs declares the same list for
 * the ACL and src/__tests__/tauriCapabilities.test.ts fails when the two drift, so this module
 * reads no hand-kept list of command names.
 *
 * What it checks (src/__tests__/ipcContract.test.ts runs it on every test run):
 * - every `invoke("name", ...)` in the frontend (src/, tests excluded) names a registered command;
 * - every registered command is a `#[tauri::command]` function, found by name;
 * - every registered command is invoked by the frontend (an unused one is attack surface), or
 *   is listed with a reason in src-tauri/tests/ipc_uninvoked.json;
 * - the payload: for a literal argument object, every key is a parameter of the command (Tauri
 *   silently drops an unknown key, so a misspelt optional argument just becomes None) and every
 *   required parameter is sent. Keys are compared in Tauri's camelCase form unless the command
 *   says `rename_all = "snake_case"`.
 *
 * How calls are found: the frontend is parsed with Vite's own parser (no regex over source, no
 * extra dependency). A call is `invoke(...)` with a string-literal first argument. A local
 * function that passes one of its own parameters as the command (`call(command, args)` ->
 * `invoke(command, args)`) is a wrapper: its calls in the same file are read the same way. A
 * wrapper must not be exported (its calls elsewhere would go unseen). Any
 * other non-literal command must say what it can be, in a comment on the line above:
 *   // ipc-commands: open_shared_chat_window, close_shared_chat_window
 * An unexplained dynamic command is a violation, so no call can escape the check.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------------------------------------
// Rust side
// ---------------------------------------------------------------------------------------------

/** Removes `//` line comments (none of the parsed Rust constructs contain `//` in a string). */
const stripRustLineComments = (text) => text.replace(/\/\/[^\n]*/g, "");

/** Command names registered with `generate_handler![...]` in lib.rs, in order. */
export function registeredCommands(libRs) {
  const start = libRs.indexOf("generate_handler![");
  if (start < 0) throw new Error("generate_handler![ not found in lib.rs");
  const open = start + "generate_handler![".length;
  const end = libRs.indexOf("]", open);
  if (end < 0) throw new Error("end of generate_handler! not found");
  return stripRustLineComments(libRs.slice(open, end))
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => e.split("::").pop());
}

/** Splits `a: A<B, C>, d: D` at top-level commas. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of text) {
    if (ch === "<" || ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ">" || ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current);
      current = "";
    } else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Parameter types Tauri supplies itself; the webview never sends them. */
const INJECTED =
  /^(?:tauri::)?(?:ipc::)?(?:State|AppHandle|Window|WebviewWindow|Webview|Request|CommandScope|GlobalScope)\b/;

/** The text between the parentheses that start at `open` (an index of "("). */
function balancedParens(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  throw new Error("unbalanced parentheses in a command signature");
}

/**
 * Every `#[tauri::command]` function in the given Rust files: name, file, whether it renames
 * its arguments to snake_case, and its webview-supplied parameters (`optional` for `Option<_>`).
 */
export function rustCommands(files) {
  const commands = new Map();
  const attr = /#\[tauri::command(?:\(([^)]*)\))?\]/g;
  for (const { file, text } of files) {
    for (const m of text.matchAll(attr)) {
      const after = text.slice(m.index + m[0].length);
      const fn =
        /^(?:\s*(?:#\[[^\]]*\]|\/\/[^\n]*))*\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z0-9_]+)\s*(?:<[^>]*>)?\s*\(/.exec(
          after
        );
      if (!fn) continue;
      const params = splitTopLevel(
        stripRustLineComments(balancedParens(after, fn.index + fn[0].length - 1))
      )
        .map((p) => {
          const colon = p.indexOf(":");
          const name = p
            .slice(0, colon)
            .replace(/^mut\s+/, "")
            .trim();
          const type = p.slice(colon + 1).trim();
          return { name, type, optional: /^Option\s*</.test(type) };
        })
        .filter((p) => !INJECTED.test(p.type));
      commands.set(fn[1], {
        name: fn[1],
        file,
        snakeCase: /rename_all\s*=\s*"snake_case"/.test(m[1] ?? ""),
        params,
      });
    }
  }
  return commands;
}

/** `foo_bar_baz` -> `fooBarBaz`, as Tauri expects command arguments by default. */
export const camelCase = (name) => name.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());

// ---------------------------------------------------------------------------------------------
// Frontend side
// ---------------------------------------------------------------------------------------------

/** Depth-first walk over an ESTree node, calling `visit(node, ancestors)`. */
function walk(node, visit, ancestors = []) {
  if (!node || typeof node.type !== "string") return;
  visit(node, ancestors);
  const next = [...ancestors, node];
  for (const key of Object.keys(node)) {
    if (key === "start" || key === "end" || key === "loc" || key === "range") continue;
    const value = node[key];
    if (Array.isArray(value)) for (const child of value) walk(child, visit, next);
    else if (value && typeof value === "object" && typeof value.type === "string")
      walk(value, visit, next);
  }
}

const isFunction = (n) =>
  n.type === "FunctionDeclaration" ||
  n.type === "FunctionExpression" ||
  n.type === "ArrowFunctionExpression";

const literalString = (n) => {
  if (!n) return null;
  if (n.type === "Literal" && typeof n.value === "string") return n.value;
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) return n.quasis[0].value.cooked;
  return null;
};

/** Static keys of a plain object literal, or null when it has spreads or computed keys. */
function objectKeys(n) {
  if (!n || n.type !== "ObjectExpression") return null;
  const keys = [];
  for (const p of n.properties) {
    if (p.type !== "Property" || p.computed) return null;
    const key = p.key.type === "Identifier" ? p.key.name : literalString(p.key);
    if (key === null) return null;
    keys.push(key);
  }
  return keys;
}

const lineOf = (text, offset) => text.slice(0, offset).split("\n").length;

/** Names listed by `// ipc-commands: a, b` on one of the two lines above `line`. */
function annotatedCommands(text, line) {
  const lines = text.split("\n");
  for (let l = line - 2; l >= Math.max(0, line - 3); l--) {
    const m = /\/\/\s*ipc-commands:\s*([a-z0-9_,\s]+)$/.exec(lines[l] ?? "");
    if (m)
      return m[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
  }
  return null;
}

/**
 * Every IPC call in one frontend file: `{ command, keys, file, line }` (`keys` null when the
 * arguments are not a plain object literal, `[]` when none are passed). Unexplained dynamic
 * commands come back in `dynamic`.
 */
export function frontendCalls(file, text) {
  const lang = file.endsWith(".tsx") ? "tsx" : file.endsWith(".ts") ? "ts" : "js";
  const ast = parseAst(text, { lang });
  const calls = [];
  const dynamic = [];
  const wrappers = new Map(); // function name -> { command: param index, args: param index }

  const record = (node, argsArg, command) => {
    const keys = argsArg === undefined ? [] : objectKeys(argsArg);
    calls.push({ command, keys, file, line: lineOf(text, node.start) });
  };

  // Names this module exports: a wrapper must stay local, or calls from other files would
  // escape the check.
  const exported = new Set();
  for (const node of ast.body) {
    if (node.type === "ExportNamedDeclaration" && !node.source) {
      for (const sp of node.specifiers ?? []) if (sp.local?.name) exported.add(sp.local.name);
    }
  }

  // Pass 1: direct invoke calls; note local wrappers.
  walk(ast, (node, ancestors) => {
    if (node.type !== "CallExpression") return;
    if (node.callee.type !== "Identifier" || node.callee.name !== "invoke") return;
    const [commandArg, argsArg] = node.arguments;
    const literal = literalString(commandArg);
    if (literal !== null) return record(node, argsArg, literal);
    // `invoke(param, args)` inside a named function: that function is a wrapper.
    const fnIndex = ancestors.findLastIndex(isFunction);
    const fn = ancestors[fnIndex];
    if (fn && commandArg?.type === "Identifier") {
      const params = fn.params.map((p) => (p.type === "Identifier" ? p.name : null));
      const commandIndex = params.indexOf(commandArg.name);
      const name =
        fn.id?.name ??
        (ancestors[fnIndex - 1]?.type === "VariableDeclarator"
          ? ancestors[fnIndex - 1].id.name
          : null);
      const isExported =
        exported.has(name) ||
        ancestors.some(
          (a) => a.type === "ExportNamedDeclaration" || a.type === "ExportDefaultDeclaration"
        );
      if (commandIndex >= 0 && name && !isExported) {
        // args: the wrapper parameter passed on as the arguments, "none" when invoke gets none,
        // "other" when it gets something else (then the payload is not checked).
        const args =
          argsArg === undefined
            ? "none"
            : argsArg.type === "Identifier" && params.includes(argsArg.name)
              ? params.indexOf(argsArg.name)
              : "other";
        wrappers.set(name, { command: commandIndex, args });
        return;
      }
    }
    const names = annotatedCommands(text, lineOf(text, node.start));
    if (names) {
      // The payload of a dynamic call is not checked: which object goes with which name is
      // not knowable statically.
      for (const command of names)
        calls.push({ command, keys: null, file, line: lineOf(text, node.start) });
      return;
    }
    dynamic.push({ file, line: lineOf(text, node.start) });
  });

  // Pass 2: calls to this file's wrappers.
  if (wrappers.size > 0) {
    walk(ast, (node) => {
      if (node.type !== "CallExpression" || node.callee.type !== "Identifier") return;
      const w = wrappers.get(node.callee.name);
      if (!w) return;
      const commandArg = node.arguments[w.command];
      const literal = literalString(commandArg);
      if (literal !== null) {
        let keys = null;
        if (w.args === "none") keys = [];
        else if (typeof w.args === "number") {
          const argsArg = node.arguments[w.args];
          keys = argsArg === undefined ? [] : objectKeys(argsArg);
        }
        calls.push({ command: literal, keys, file, line: lineOf(text, node.start) });
        return;
      }
      const names = annotatedCommands(text, lineOf(text, node.start));
      if (names) {
        for (const command of names)
          calls.push({ command, keys: null, file, line: lineOf(text, node.start) });
        return;
      }
      dynamic.push({ file, line: lineOf(text, node.start) });
    });
  }
  return { calls, dynamic };
}

// ---------------------------------------------------------------------------------------------
// The contract
// ---------------------------------------------------------------------------------------------

/**
 * Compares frontend calls with the registered commands. Returns a list of violations (strings);
 * empty means the contract holds.
 */
export function checkContract({ registered, commands, calls, dynamic, uninvokedByDesign = {} }) {
  const violations = [];
  const registeredSet = new Set(registered);
  const seen = new Set(registered.filter((c, i) => registered.indexOf(c) !== i));
  for (const dup of seen) violations.push(`${dup} is registered more than once`);

  for (const d of dynamic) {
    violations.push(
      `${d.file}:${d.line}: invoke() with a command name that is neither a string literal nor ` +
        `listed in an "// ipc-commands: ..." comment on the line above`
    );
  }
  for (const name of registered) {
    if (!commands.has(name)) {
      violations.push(
        `${name} is registered in generate_handler! but no #[tauri::command] fn ${name} exists`
      );
    }
  }
  const invoked = new Set();
  for (const call of calls) {
    invoked.add(call.command);
    if (!registeredSet.has(call.command)) {
      violations.push(
        `${call.file}:${call.line}: invoke("${call.command}") names no registered command ` +
          `(not in generate_handler! in src-tauri/src/lib.rs)`
      );
      continue;
    }
    const command = commands.get(call.command);
    if (!command || call.keys === null) continue;
    const expected = new Map(
      command.params.map((p) => [command.snakeCase ? p.name : camelCase(p.name), p])
    );
    for (const key of call.keys) {
      if (!expected.has(key)) {
        violations.push(
          `${call.file}:${call.line}: invoke("${call.command}") sends "${key}", which is not a ` +
            `parameter of ${command.file} fn ${command.name} (expects: ${[...expected.keys()].join(", ") || "none"})`
        );
      }
    }
    for (const [key, p] of expected) {
      if (!p.optional && !call.keys.includes(key)) {
        violations.push(
          `${call.file}:${call.line}: invoke("${call.command}") does not send required "${key}" ` +
            `(${command.file} fn ${command.name}(${p.name}: ${p.type}))`
        );
      }
    }
  }
  for (const [name, reason] of Object.entries(uninvokedByDesign)) {
    if (!registeredSet.has(name)) {
      violations.push(
        `${name} is listed as uninvoked by design but is not registered: drop it from the list`
      );
    } else if (invoked.has(name)) {
      violations.push(
        `${name} is listed as uninvoked by design but the frontend invokes it: drop it from the list`
      );
    } else if (!String(reason ?? "").trim()) {
      violations.push(`${name} is listed as uninvoked by design without a reason`);
    }
  }
  for (const name of registered) {
    if (!invoked.has(name) && !Object.hasOwn(uninvokedByDesign, name)) {
      violations.push(
        `${name} is registered (callable from the webview) but no frontend code invokes it: ` +
          `remove it, or invoke it`
      );
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------------------------
// Reading the repository
// ---------------------------------------------------------------------------------------------

function listFiles(dir, accept) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue;
      out.push(...listFiles(full, accept));
    } else if (accept(entry.name)) out.push(full);
  }
  return out;
}

/** Everything the contract is computed from, read from the repository at `root`. */
export function loadContractInputs(root = ROOT) {
  const rel = (file) => path.relative(root, file).split(path.sep).join("/");
  const libRs = fs.readFileSync(path.join(root, "src-tauri/src/lib.rs"), "utf8");
  const rsFiles = listFiles(path.join(root, "src-tauri/src"), (n) => n.endsWith(".rs")).map(
    (file) => ({ file: rel(file), text: fs.readFileSync(file, "utf8") })
  );
  const frontendFiles = listFiles(
    path.join(root, "src"),
    (n) => /\.(ts|tsx)$/.test(n) && !/\.d\.ts$/.test(n) && !/\.test\.tsx?$/.test(n)
  );
  const calls = [];
  const dynamic = [];
  for (const file of frontendFiles) {
    const text = fs.readFileSync(file, "utf8");
    if (!text.includes("invoke")) continue;
    const found = frontendCalls(rel(file), text);
    calls.push(...found.calls);
    dynamic.push(...found.dynamic);
  }
  return { registered: registeredCommands(libRs), commands: rustCommands(rsFiles), calls, dynamic };
}

/**
 * Registered commands no frontend code invokes, each with the reason it stays registered.
 * Kept in src-tauri/tests/ipc_uninvoked.json so a change to it is a reviewed diff; the check
 * fails if an entry is stale (no longer registered, or now invoked).
 */
export function loadUninvokedByDesign(root = ROOT) {
  const file = path.join(root, "src-tauri/tests/ipc_uninvoked.json");
  if (!fs.existsSync(file)) return {};
  const { commands } = JSON.parse(fs.readFileSync(file, "utf8"));
  return commands ?? {};
}

function main() {
  const inputs = loadContractInputs();
  const violations = checkContract({ ...inputs, uninvokedByDesign: loadUninvokedByDesign() });
  const invoked = new Set(inputs.calls.map((c) => c.command));
  console.log(
    `IPC contract: ${inputs.registered.length} registered commands, ${inputs.commands.size} ` +
      `#[tauri::command] fns, ${inputs.calls.length} frontend calls to ${invoked.size} commands.`
  );
  if (violations.length === 0) {
    console.log("No violations.");
    return;
  }
  console.error(`${violations.length} violation(s):`);
  for (const v of violations) console.error(`  - ${v}`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
