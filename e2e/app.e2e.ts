/**
 * End-to-end workflows in the real Kai window (CI-04): the built app, a real shell, real
 * keystrokes through WebDriver. Run with `npm run test:e2e` (see e2e/globalSetup.ts for what it
 * needs and how it is kept away from a Kai already running on the machine).
 *
 * Commands are chosen to behave the same in cmd, PowerShell and bash (`echo`, `exit N`).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCodeModeSignal } from "../src/core/codeModeSignal";
import { DRIVER_URL, appPath } from "./globalSetup";
import { Key, Session, endStartupShell, killApp, waitFor } from "./webdriver";

/** The visible tab's area (hidden tabs stay mounted with display: none). */
const VISIBLE = '.tab-content[style*="block"]';

let s: Session;

/** Text of the visible tab's active pane (DOM renderer, so the rows are real text). */
const paneText = () =>
  s.execute<string>(
    `const root = document.querySelector(arguments[0]);
     const pane = root && (root.querySelector('.active-pane .xterm-rows') || root.querySelector('.xterm-rows'));
     return pane ? pane.textContent : '';`,
    VISIBLE
  );

const count = (css: string) =>
  s.execute<number>("return document.querySelectorAll(arguments[0]).length;", css);

/** The visible tab's active terminal input. */
const terminalInput = () =>
  waitFor("the terminal's input", async () => {
    const found = await s.findAll(`${VISIBLE} .active-pane .xterm-helper-textarea`);
    return found[0] ?? (await s.findAll(`${VISIBLE} .xterm-helper-textarea`))[0];
  });

/** Types into the visible tab's active terminal. */
async function typeInTerminal(text: string) {
  await s.type(await terminalInput(), text);
}

/** Focuses the visible tab's active terminal, as a user would have it before a shortcut. */
async function focusTerminal() {
  await s.focus(await terminalInput());
}

/** The window's visible text, for a failure message (what the user would have seen). */
const screenText = () =>
  s.execute<string>("return document.body.innerText.slice(-2000);").catch(() => "(unavailable)");

/** `waitFor`, and on timeout the window's text in the error. */
async function expectSoon<T>(what: string, probe: () => Promise<T | null | undefined | false>) {
  try {
    return await waitFor(what, probe);
  } catch (err) {
    // `cause` keeps the original error (the project's lib is ES2020, before Error's options).
    const message = `${(err as Error).message}\n--- window text ---\n${await screenText()}`;
    throw Object.assign(new Error(message), { cause: err });
  }
}

/** What the backend says the window's sessions are doing (the running-work policy's input). */
const workReport = () =>
  s.execute<{ sessions: number; running: string[]; unknown: string[] }>(
    "return window.__TAURI_INTERNALS__.invoke('pty_work_report', {});"
  );

/** Writes a Node script into a fresh folder; returns its path and a cleanup. */
function nodeScript(name: string, source: string) {
  const dir = mkdtempSync(join(tmpdir(), `kai-e2e-${name}-`));
  const script = join(dir, `${name}.cjs`);
  writeFileSync(script, source);
  return { script, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Runs a command-palette entry by its label. */
async function runPaletteCommand(label: string) {
  await focusTerminal();
  await s.chord(Key.Control, Key.Shift, "p");
  const input = await waitFor(
    "the command palette",
    async () => (await s.findAll(".command-palette-modal input"))[0]
  );
  await s.type(input, label);
  await s.chord(Key.Enter);
}

/** Waits until the visible pane shows a prompt (any output at all). */
const waitForPrompt = () =>
  waitFor("a shell prompt", async () => (await paneText()).trim().length > 0, 30_000);

beforeEach(async () => {
  s = await Session.create(DRIVER_URL, appPath());
  await waitFor(
    "the first terminal",
    async () => (await count(".xterm-helper-textarea")) > 0,
    60_000
  );
  // A setup reload must not reattach the startup shell (see endStartupShell).
  await endStartupShell(s);
  // A clean start for every test (the e2e profile is the app's own, see globalSetup), with the
  // DOM renderer so terminal text can be read: WebGL draws the rows into a canvas.
  await s.execute(
    "localStorage.clear(); localStorage.setItem('kai_renderer', 'dom'); location.reload();"
  );
  await waitFor("the terminal after reload", async () => (await count(".xterm-rows")) > 0, 60_000);
  await waitForPrompt();
});

afterEach(async () => {
  await s?.quit().catch(() => {});
  // Whatever the quit left (or a session that never started): the next test starts clean.
  killApp(appPath());
});

describe("Kai end to end", () => {
  it("starts a shell and runs a command in it", async () => {
    await typeInTerminal(`echo kai-e2e-ok${Key.Enter}`);
    // Once in the typed command line, once in its output.
    await waitFor("the command's output", async () => {
      const text = await paneText();
      return (text.match(/kai-e2e-ok/g) ?? []).length >= 2;
    });
  });

  it("Ctrl+Shift+T opens a second tab", async () => {
    expect(await count("[data-tab-id]")).toBe(1);
    await focusTerminal();
    await s.chord(Key.Control, Key.Shift, "t");
    await waitFor("a second tab", async () => (await count("[data-tab-id]")) === 2);
    await waitForPrompt(); // the new tab has its own shell
  });

  it("Alt+Shift+= splits the terminal into two panes", async () => {
    await focusTerminal();
    await s.chord(Key.Alt, Key.Shift, "=");
    await waitFor("two panes", async () => (await count(`${VISIBLE} .pane-grid-pane`)) === 2);
    await waitFor("two terminals", async () => (await count(`${VISIBLE} .xterm-rows`)) === 2);
  });

  it("Ctrl+Shift+F opens find in terminal", async () => {
    await focusTerminal();
    await s.chord(Key.Control, Key.Shift, "f");
    await waitFor("the search bar", async () => (await count(".terminal-search-bar")) === 1);
  });

  it("Ctrl+Shift+P opens the command palette and Escape closes it", async () => {
    await focusTerminal();
    await s.chord(Key.Control, Key.Shift, "p");
    await waitFor("the command palette", async () => (await count(".command-palette-modal")) === 1);
    await s.chord(Key.Escape);
    await waitFor(
      "the palette to close",
      async () => (await count(".command-palette-modal")) === 0
    );
  });

  it("the app's CSP lets WebAssembly compile (inline images) but still blocks eval", async () => {
    // The smallest valid module: the magic number and version.
    const wasm = await s.execute<string>(
      `return WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
         .then(() => "compiled", (e) => "blocked: " + e.message);`
    );
    expect(wasm).toBe("compiled");
    // Eval must stay blocked for page code. (Code injected through WebDriver runs via DevTools,
    // which the CSP exempts, so the string is handed to setTimeout and runs as a page task.)
    const evalProbe = await s.execute<{ ran: boolean; violations: string[] }>(
      `return new Promise((done) => {
         const violations = [];
         document.addEventListener("securitypolicyviolation", (e) => violations.push(e.violatedDirective + " " + e.blockedURI));
         window.__kaiEvalProbe = false;
         try { setTimeout("window.__kaiEvalProbe = true", 0); } catch (e) {}
         setTimeout(() => done({ ran: window.__kaiEvalProbe, violations }), 300);
       });`
    );
    expect(evalProbe.ran).toBe(false);
    expect(evalProbe.violations).toContain("script-src eval");
  });

  it("the footer shows Code Mode while a `kai <agent>` run announces it, and Terminal after", async () => {
    // What `kai <agent>` writes on the pane's own output (src/cli/activeProject.ts), from a
    // script so the escape bytes survive any shell's quoting.
    const dir = mkdtempSync(join(tmpdir(), "kai-e2e-codemode-"));
    const script = join(dir, "announce.cjs");
    writeFileSync(
      script,
      [
        `process.stdout.write(${JSON.stringify(buildCodeModeSignal(dir))} + "kai-e2e-code-start\\n");`,
        `setTimeout(() => process.stdout.write(${JSON.stringify(buildCodeModeSignal(null))} + "kai-e2e-code-stop\\n"), 6000);`,
      ].join("\n")
    );
    const pill = () =>
      s.execute<string>(
        "const p = document.querySelector('.status-mode-pill'); return p ? p.textContent : '';"
      );
    try {
      await typeInTerminal(`node "${script}"${Key.Enter}`);
      await expectSoon("the Code Mode pill", async () => (await pill()).includes("Code Mode"));
      await expectSoon(
        "the Terminal pill after the run",
        async () =>
          (await paneText()).includes("kai-e2e-code-stop") && (await pill()) === "Terminal"
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a reload keeps the running shell: its output carries on, no command is typed again (REL2-04)", async () => {
    // A command that keeps printing a rising counter. If the reload restarted the shell, the
    // counter would stop (or start again from 1); kept, it carries on past what was seen before.
    const { script, cleanup } = nodeScript(
      "ticks",
      "let n = 0; const t = setInterval(() => { n += 1; process.stdout.write(`kai-tick-${n}\\n`); if (n >= 200) clearInterval(t); }, 250);"
    );
    const highestTick = async () =>
      Math.max(0, ...[...(await paneText()).matchAll(/kai-tick-(\d+)/g)].map((m) => Number(m[1])));
    try {
      await typeInTerminal(`node "${script}"${Key.Enter}`);
      await expectSoon("the counter to start", async () => (await highestTick()) >= 4);
      const before = await workReport();
      expect(before.running.length, "the counting command is running").toBe(1);
      const seenBefore = await highestTick();

      await s.execute("location.reload();");
      await waitFor(
        "the terminal after reload",
        async () => (await count(".xterm-rows")) > 0,
        60_000
      );
      // Same session (same backend id), still running, and the counter carries on.
      await expectSoon(
        "the counter to carry on after the reload",
        async () => (await highestTick()) > seenBefore + 4
      );
      const after = await workReport();
      expect(after.running).toEqual(before.running);
      expect(await count("[data-tab-id]")).toBe(1); // the same tab, not a "Recovered" extra one
    } finally {
      cleanup();
    }
  });

  it("loading a workspace over running work asks first; Cancel keeps it running (REL2-02)", async () => {
    const { script, cleanup } = nodeScript("busy", "setTimeout(() => {}, 120000);");
    try {
      // A saved layout to load.
      await runPaletteCommand("Manage Named Workspaces");
      const save = await expectSoon("the workspace dialog", async () => {
        const buttons = await s.findAll(".workspace-name-row button");
        return buttons[0];
      });
      // Opening the dialog the first time can also list the live layout as "Restored session"
      // (the one-time legacy migration, loaded after the dialog renders), so look for the saved
      // one by its default name ("Workspace N") instead of counting cards.
      await s.click(save);
      await expectSoon("the saved workspace", async () =>
        s.execute<boolean>(
          `return [...document.querySelectorAll('.workspace-card')]
             .some((c) => /^\\s*Workspace \\d+/.test(c.textContent || ''));`
        )
      );
      await s.chord(Key.Escape);
      await waitFor("the dialog to close", async () => (await count(".workspace-card")) === 0);

      // Work that loading would end.
      await typeInTerminal(`node "${script}"${Key.Enter}`);
      const running = await expectSoon("the command to count as running", async () => {
        const report = await workReport();
        return report.running.length === 1 ? report.running : null;
      });

      const restore = async () => {
        await runPaletteCommand("Manage Named Workspaces");
        const button = await expectSoon(
          "the Restore button",
          async () => (await s.findAll('.workspace-card button[title="Restore Workspace"]'))[0]
        );
        await s.click(button);
        return expectSoon(
          "the confirmation",
          async () => (await s.findAll('[role="alertdialog"]'))[0]
        );
      };

      // Asked; Cancel leaves the running command alone.
      await restore();
      // The dialog fades in, and WebDriver reports no text for an element that is still fully
      // transparent: wait until the question can be read instead of reading it once. Looked up
      // afresh each time, so a re-render cannot leave a stale element behind.
      await expectSoon("the question to be readable", async () => {
        const dialog = (await s.findAll('[role="alertdialog"]'))[0];
        return dialog && (await s.text(dialog)).includes("Replace the open tabs?");
      });
      const cancel = await waitFor("Cancel", async () => {
        for (const b of await s.findAll('[role="alertdialog"] button')) {
          if ((await s.text(b)) === "Cancel") return b;
        }
        return null;
      });
      await s.click(cancel);
      await waitFor(
        "the confirmation to close",
        async () => (await count('[role="alertdialog"]')) === 0
      );
      expect((await workReport()).running).toEqual(running);

      // Asked again; confirming ends exactly that work and loads the layout.
      await restore();
      const confirm = await waitFor("Load workspace", async () => {
        for (const b of await s.findAll('[role="alertdialog"] button')) {
          if ((await s.text(b)) === "Load workspace") return b;
        }
        return null;
      });
      await s.click(confirm);
      await expectSoon("the running command to end", async () => {
        const report = await workReport();
        return !report.running.includes(running[0]);
      });
      await waitForPrompt();
    } finally {
      cleanup();
    }
  });

  it("a failed shell keeps its pane with the exit code, and Restart starts a new shell (FUNC-09)", async () => {
    // In a second tab: the only shell of a window dying within seconds of opening is treated as
    // a shell that never started (Retry banner), which is a different guard.
    await focusTerminal();
    await s.chord(Key.Control, Key.Shift, "t");
    await waitFor("a second tab", async () => (await count("[data-tab-id]")) === 2);
    await waitForPrompt();
    await typeInTerminal(`exit 3${Key.Enter}`);
    const bar = await expectSoon(
      "the exit bar",
      async () => (await s.findAll(".pane-exit-bar"))[0]
    );
    expect(await s.attribute(bar, "aria-label")).toBe("Shell exited with code 3");
    const restart = (await s.findAll(".pane-exit-bar button"))[0];
    expect(await s.text(restart)).toBe("Restart");
    await s.click(restart);
    await waitFor("the exit bar to go", async () => (await count(".pane-exit-bar")) === 0);
    await waitForPrompt();
    await typeInTerminal(`echo kai-e2e-again${Key.Enter}`);
    await waitFor(
      "output from the new shell",
      async () => ((await paneText()).match(/kai-e2e-again/g) ?? []).length >= 2
    );
  });
});
