/**
 * FUNC-07 in the real app, with the real Tauri window list and window labels (an ACL that denied
 * them would make the feature silently do nothing, which unit tests with mocks cannot see).
 *
 * WebDriver starts every session in a fresh temporary WebView2 profile, so a real quit and
 * relaunch cannot be observed here (storage never survives a session). The previous session is
 * therefore written into storage and the main page reloaded, which is what a launch reads.
 *
 * Since REL2-04 a reload keeps the window's running shells and rebuilds its tabs around them,
 * and then (by design) offers no restore. So before the reload the main window's own shells are
 * ended, as they would be by a quit: the backend then keeps nothing for it and the page starts
 * the way a launch does. The second window stays open and its shell keeps running.
 */
import { afterEach, describe, expect, it } from "vitest";
import { DRIVER_URL, appPath } from "./globalSetup";
import {
  Key,
  Session,
  endStartupShell,
  killApp,
  sessionIds as liveSessionIds,
  waitFor,
} from "./webdriver";

let s: Session | undefined;

const count = (css: string) =>
  s!.execute<number>("return document.querySelectorAll(arguments[0]).length;", css);

/** Labels of the open windows, through the same Tauri API the app uses. */
const windowLabels = () =>
  s!.execute<string[]>(
    "return window.__TAURI_INTERNALS__.invoke('plugin:window|get_all_windows');"
  );

/** Ids of every live terminal session (all windows). */
const sessionIds = () => liveSessionIds(s!);

const savedExtras = () =>
  s!.execute<Record<string, { tabs: Array<{ title: string }> }>>(
    "return JSON.parse(localStorage.getItem('terminal_extra_windows_v1') || '{}');"
  );

afterEach(async () => {
  await s?.quit().catch(() => {});
  s = undefined;
  killApp(appPath());
});

describe("windows of the last session (FUNC-07)", () => {
  it("another window saves under its label; the previous windows are offered and reopened", async () => {
    s = await Session.create(DRIVER_URL, appPath());
    await waitFor(
      "the first terminal",
      async () => (await count(".xterm-helper-textarea")) > 0,
      60_000
    );
    const main = (await s.windowHandles())[0];
    // The main window's sessions, tracked by difference (session info carries no window).
    const mainSessions = new Set(
      await waitFor("the first shell", async () => {
        const ids = await sessionIds();
        return ids.length === 1 ? ids : null;
      })
    );

    // A second window saves its tabs under its own label.
    await s.focus((await s.findAll(".xterm-helper-textarea"))[0]);
    await s.chord(Key.Control, Key.Shift, "n");
    await waitFor("a second window", async () => (await windowLabels()).length === 2);
    const live = (await windowLabels()).find((l) => l !== "main")!;
    await waitFor("its saved layout", async () => Boolean((await savedExtras())[live]), 15_000);
    const otherWindowSessions = new Set(
      await waitFor("the second window's shell", async () => {
        const ids = (await sessionIds()).filter((id) => !mainSessions.has(id));
        return ids.length === 1 ? ids : null;
      })
    );

    // The main window gets a second tab, saved the normal way (the reload below flushes it).
    await s.switchToWindow(main);
    await s.focus((await s.findAll(".xterm-helper-textarea"))[0]);
    await s.chord(Key.Control, Key.Shift, "t");
    await waitFor(
      "a second tab in the main window",
      async () => (await count("[data-tab-id]")) === 2
    );
    for (const id of await waitFor("the main window's second shell", async () => {
      const ids = (await sessionIds()).filter(
        (x) => !mainSessions.has(x) && !otherWindowSessions.has(x)
      );
      return ids.length === 1 ? ids : null;
    })) {
      mainSessions.add(id);
    }

    // As a quit would: the main window's shells end (the other window's keeps running).
    for (const id of mainSessions) {
      await s.execute(
        "return window.__TAURI_INTERNALS__.invoke('close_pty', { id: arguments[0] });",
        id
      );
    }
    await waitFor("the main window's shells to end", async () => {
      const ids = await sessionIds();
      return (
        [...mainSessions].every((id) => !ids.includes(id)) &&
        [...otherWindowSessions].every((id) => ids.includes(id))
      );
    });

    // A window of the previous session that is not open now, with two tabs.
    await s.execute(
      `const extras = JSON.parse(localStorage.getItem('terminal_extra_windows_v1') || '{}');
       extras['term-7'] = { tabs: [{ title: 'w-a' }, { title: 'w-b' }], activeIndex: 1, savedAt: 1 };
       localStorage.setItem('terminal_extra_windows_v1', JSON.stringify(extras));
       location.reload();`
    );
    await waitFor(
      "the restore offer",
      async () => (await s!.findAll('[aria-label="Restore previous session"]'))[0],
      60_000
    );
    // The live second window is not part of the offer. Read from the DOM, not WebDriver's
    // rendered text: the message is a shrinkable, overflow-hidden flex item, and in a narrow
    // window (Xvfb's default screen) WebKitWebDriver reports only the button labels. Query the
    // banner afresh on every read: a held element reference goes stale when React re-renders it,
    // and every read then throws.
    const offerText = () =>
      s!.execute<string>(
        `const t = document.querySelector('[aria-label="Restore previous session"] .banner-text');
         return t ? t.textContent : "(no banner)";`
      );
    // The banner shows this window's own tabs first ("2 tabs"); the other windows join once the
    // async live-window query answers, so wait for the full offer instead of reading it once.
    let offer = "";
    try {
      await waitFor("the offer to include the other window", async () => {
        offer = await offerText();
        return offer.includes("in 2 windows");
      });
    } catch (err) {
      // Say whether the saved window was lost from storage or just not offered.
      const saved = Object.keys(await savedExtras()).join(", ");
      // waitFor always throws an Error; its message carries the last probe failure.
      if (err instanceof Error) {
        err.message = `restore offer was "${offer}"; saved extra windows: [${saved}]; ${err.message}`;
      }
      throw err;
    }
    expect(offer).toContain("4 tabs in 2 windows");
    expect(await count("[data-tab-id]")).toBe(1); // a fresh starter tab until Load

    // The banner sits over the terminal area: its buttons must take the click, not xterm.
    const onTop = await s.execute<boolean>(
      `const b = document.querySelector('[aria-label="Restore previous session"] button');
       const r = b.getBoundingClientRect();
       const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
       return hit === b || b.contains(hit);`
    );
    expect(onTop).toBe(true);

    const before = new Set(await s.windowHandles());
    await s.click((await s.findAll('[aria-label="Restore previous session"] button'))[0]);
    const reopened = await waitFor("the other window to reopen", async () =>
      (await s!.windowHandles()).find((h) => !before.has(h))
    );
    await s.switchToWindow(reopened);
    await waitFor("its two tabs", async () => (await count("[data-tab-id]")) === 2);
    const strip = await s.execute<string>(
      "return [...document.querySelectorAll('[data-tab-id]')].map((t) => t.textContent).join('|');"
    );
    expect(strip).toContain("w-a");
    expect(strip).toContain("w-b");

    // The main window got its own two tabs back.
    await s.switchToWindow(main);
    await waitFor(
      "the main window's restored tabs",
      async () => (await count("[data-tab-id]")) === 2
    );
  });
});

/** Opens the tab strip's context menu on the tab at `index` (as a right-click would). */
const openTabMenu = (index: number) =>
  s!.execute<boolean>(
    `const tab = document.querySelectorAll('[data-tab-id]')[arguments[0]];
     if (!tab) return false;
     const r = tab.getBoundingClientRect();
     tab.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5 }));
     return true;`,
    index
  );

/** Clicks the context-menu entry whose text starts with `label`. */
const clickMenuItem = (label: string) =>
  waitFor(`the "${label}" menu entry`, () =>
    s!.execute<boolean>(
      `const item = [...document.querySelectorAll('.tab-context-menu [role="menuitem"]')]
         .find((b) => b.textContent.trim().startsWith(arguments[0]) && !b.disabled);
       if (!item) return false;
       item.click();
       return true;`,
      label
    )
  );

/** Text of the visible tab's terminal (DOM renderer). */
const paneText = () =>
  s!.execute<string>(
    `const root = document.querySelector('.tab-content[style*="block"]');
     const rows = root && root.querySelector('.xterm-rows');
     return rows ? rows.textContent : '';`
  );

const typeInVisibleTerminal = async (text: string) => {
  const input = await waitFor(
    "the visible terminal's input",
    async () => (await s!.findAll('.tab-content[style*="block"] .xterm-helper-textarea'))[0]
  );
  await s!.type(input, text);
};

describe("tab tear-off and merge (FUNC-07): the shell moves with its tab", () => {
  it("Move to new window carries the running shell; Merge all windows brings it back", async () => {
    s = await Session.create(DRIVER_URL, appPath());
    await waitFor(
      "the first terminal",
      async () => (await count(".xterm-helper-textarea")) > 0,
      60_000
    );
    // DOM renderer, so terminal text can be read (shared by every window: same origin). The
    // setup reload must not reattach the startup shell (see endStartupShell).
    await endStartupShell(s);
    await s.execute(
      "localStorage.clear(); localStorage.setItem('kai_renderer', 'dom'); location.reload();"
    );
    await waitFor(
      "the terminal after reload",
      async () => (await count(".xterm-rows")) > 0,
      60_000
    );
    const main = (await s.windowHandles())[0];

    // A second tab whose shell has printed something of its own.
    await s.focus((await s.findAll(".xterm-helper-textarea"))[0]);
    await s.chord(Key.Control, Key.Shift, "t");
    await waitFor("a second tab", async () => (await count("[data-tab-id]")) === 2);
    await waitFor("its prompt", async () => (await paneText()).trim().length > 0, 30_000);
    const marker = `kai-moved-${Date.now()}`;
    await typeInVisibleTerminal(`echo ${marker}${Key.Enter}`);
    await waitFor(
      "the marker",
      async () => ((await paneText()).match(new RegExp(marker, "g")) ?? []).length >= 2
    );

    // Tear it off.
    const before = new Set(await s.windowHandles());
    expect(await openTabMenu(1)).toBe(true);
    await clickMenuItem("Move to new window");
    const torn = await waitFor("the new window", async () =>
      (await s!.windowHandles()).find((h) => !before.has(h))
    );
    await waitFor(
      "one tab left in the main window",
      async () => (await count("[data-tab-id]")) === 1
    );

    // In the new window: the same shell, with what it printed, still taking commands.
    await s.switchToWindow(torn);
    await waitFor("the moved tab", async () => (await count("[data-tab-id]")) === 1, 30_000);
    await waitFor(
      "the moved shell's output",
      async () => (await paneText()).includes(marker),
      30_000
    );
    const after = `kai-after-move-${Date.now()}`;
    await typeInVisibleTerminal(`echo ${after}${Key.Enter}`);
    await waitFor(
      "the moved shell to answer",
      async () => ((await paneText()).match(new RegExp(after, "g")) ?? []).length >= 2
    );

    // Merge everything back into the main window.
    await s.switchToWindow(main);
    await waitFor(
      "the other window to be known",
      () =>
        openTabMenu(0).then(async (opened) => {
          if (!opened) return false;
          const has = await s!.execute<boolean>(
            `return [...document.querySelectorAll('.tab-context-menu [role="menuitem"]')].some((b) => b.textContent.includes('Merge all windows here'));`
          );
          if (!has) await s!.chord(Key.Escape);
          return has;
        }),
      20_000
    );
    await clickMenuItem("Merge all windows here");
    await waitFor(
      "the moved tab back in the main window",
      async () => (await count("[data-tab-id]")) === 2,
      30_000
    );
    await waitFor(
      "the other window to close",
      async () => (await windowLabels()).length === 1,
      30_000
    );

    // The merged tab is the same shell: everything it printed, in both windows, is there.
    const tabs = await s.findAll("[data-tab-id]");
    await s.click(tabs[1]);
    await waitFor(
      "the merged tab's output",
      async () => {
        const text = await paneText();
        return text.includes(marker) && text.includes(after);
      },
      30_000
    );
  });
});
