// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, Root } from "react-dom/client";
import {
  SettingsModal,
  countChangedSettings,
  settingsFieldErrors,
} from "../components/SettingsModal";
import { DEFAULT_SETTINGS, SettingsService } from "../services/settingsService";
import type { UserSettings } from "../types/terminal";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onSaveSettings = vi.fn();

const render = (settings: UserSettings = DEFAULT_SETTINGS) =>
  act(async () =>
    root.render(
      <SettingsModal
        isOpen
        onClose={onClose}
        settings={settings}
        onSaveSettings={onSaveSettings}
        shells={[]}
      />
    )
  );
const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T>(sel);
const button = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label
  );
const click = (el: Element | null | undefined) =>
  act(async () => {
    expect(el).toBeTruthy();
    (el as HTMLElement).click();
  });
const type = (input: HTMLInputElement, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const nav = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>(".settings-nav-btn")].find((b) =>
    b.textContent?.includes(label)
  )!;
const status = () => $(".settings-status")?.textContent ?? "";
const save = () =>
  button("Save settingsCtrl S") ?? $<HTMLButtonElement>(".settings-footer .btn-primary")!;

beforeEach(() => {
  onClose.mockReset();
  onSaveSettings.mockReset();
  localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("countChangedSettings", () => {
  it("counts each changed setting, and each changed shortcut on its own", () => {
    const base = SettingsService.normalize(DEFAULT_SETTINGS);
    expect(countChangedSettings(base, base)).toBe(0);
    const next = SettingsService.normalize({
      ...DEFAULT_SETTINGS,
      cursorBlink: !DEFAULT_SETTINGS.cursorBlink,
      keybindings: { ...DEFAULT_SETTINGS.keybindings, newTab: "Ctrl+Alt+T", nextTab: "Ctrl+Alt+N" },
    });
    expect(countChangedSettings(next, base)).toBe(3);
  });
});

describe("settingsFieldErrors", () => {
  it("flags values Save would otherwise clamp", () => {
    expect(settingsFieldErrors(DEFAULT_SETTINGS, false)).toEqual([]);
    const bad = settingsFieldErrors(
      { ...DEFAULT_SETTINGS, scrollback: 5_000_000, fontSize: Number.NaN, terminalPaddingX: 2.5 },
      false
    );
    expect(bad.map((e) => e.inputId)).toEqual([
      "font-size-input",
      "padding-x-input",
      "scrollback-input",
    ]);
    expect(settingsFieldErrors({ ...DEFAULT_SETTINGS, fontFamily: "  " }, true)[0].inputId).toBe(
      "custom-font-input"
    );
  });
});

describe("SettingsModal", () => {
  it("has side navigation, a search box and no header icon", async () => {
    await render();
    const labels = [...host.querySelectorAll(".settings-nav-btn")].map((b) => b.textContent);
    expect(labels).toEqual([
      "Appearance",
      "Font & display",
      "Shell & tools",
      "Shortcuts",
      "Updates & about",
    ]);
    expect($('[role="tablist"]')?.getAttribute("aria-orientation")).toBe("vertical");
    expect($('input[aria-label="Search settings"]')).not.toBeNull();
    const header = $(".settings-header")!;
    expect(
      [...header.querySelectorAll("svg")].every((svg) => svg.closest("button, .settings-search"))
    ).toBe(true);
  });

  it("moves between sections with the arrow keys", async () => {
    await render();
    nav("Appearance").focus();
    await act(async () => {
      nav("Appearance").dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })
      );
    });
    expect(nav("Font & display").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(nav("Font & display"));
  });

  it("puts the YouTube music player switch in Appearance", async () => {
    await render();
    const music = $<HTMLButtonElement>('[role="switch"][aria-label="YouTube music player"]')!;
    expect(music.closest('section[aria-label="Appearance"]')).not.toBeNull();
  });

  it("counts unsaved changes, Saves without closing, then says Saved", async () => {
    await render();
    expect(status()).toBe("No unsaved changes");
    expect(save().disabled).toBe(true);
    expect(button("Close")).toBeDefined();

    await click($('[role="switch"][aria-label="Cursor blink"]'));
    await click(button("Bar"));
    expect(status()).toBe("2 unsaved changes");
    expect(button("Discard")).toBeDefined();
    expect(save().disabled).toBe(false);

    await click(save());
    expect(onSaveSettings).toHaveBeenCalledTimes(1);
    expect(onSaveSettings.mock.calls[0][0]).toMatchObject({
      cursorBlink: !DEFAULT_SETTINGS.cursorBlink,
      cursorStyle: "bar",
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(status()).toBe("Saved");
    expect(save().disabled).toBe(true);
  });

  it("Ctrl+S saves", async () => {
    await render();
    await click($('[role="switch"][aria-label="Cursor blink"]'));
    await act(async () => {
      $(".settings-main")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })
      );
    });
    expect(onSaveSettings).toHaveBeenCalledTimes(1);
  });

  it("Discard puts the form back to the saved settings", async () => {
    await render();
    const blink = () => $('[role="switch"][aria-label="Cursor blink"]')!;
    const before = blink().getAttribute("aria-checked");
    await click(blink());
    await click(button("Discard"));
    expect(blink().getAttribute("aria-checked")).toBe(before);
    expect(status()).toBe("No unsaved changes");
  });

  it("shows a value out of range, blocks Save, and takes you to it", async () => {
    await render();
    await click(nav("Font & display"));
    const scrollback = $<HTMLInputElement>("#scrollback-input")!;
    await type(scrollback, "5000000");
    expect(scrollback.getAttribute("aria-invalid")).toBe("true");
    expect(host.textContent).toContain("Scrollback must be between 1,000 and 100,000 lines.");
    expect(status()).toBe("Fix 1 error to save");
    expect(save().disabled).toBe(true);

    await click(nav("Appearance"));
    expect($(".settings-callout")?.textContent).toContain("Font & display → Scrollback");
    vi.useFakeTimers();
    try {
      await click(button("Go to setting"));
      await act(async () => {
        vi.runAllTimers();
      });
    } finally {
      vi.useRealTimers();
    }
    expect(nav("Font & display").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement?.id).toBe("scrollback-input");
  });

  it("search finds settings across sections and says when nothing matches", async () => {
    await render();
    const search = $<HTMLInputElement>('input[aria-label="Search settings"]')!;
    await type(search, "cursor");
    const titles = () => [...host.querySelectorAll(".set-row-title")].map((t) => t.textContent);
    // "Cursor" is also an editor, so the editor row matches too.
    expect(titles()).toEqual(["Cursor style", "Cursor blink", "Default code editor"]);
    await type(search, "restore session");
    expect(titles()).toEqual(["Restore previous session automatically"]);
    expect($(".settings-result-heading")?.textContent).toBe("Shell & tools");
    await type(search, "zzzz");
    expect(host.textContent).toContain("No settings match “zzzz”.");
  });

  it("search points into the shortcut list, filtered", async () => {
    await render();
    await type($<HTMLInputElement>('input[aria-label="Search settings"]')!, "split");
    await click(button("Show shortcuts"));
    expect(nav("Shortcuts").getAttribute("aria-selected")).toBe("true");
    expect($<HTMLInputElement>("input.shortcut-filter")!.value).toBe("split");
  });

  it("Escape in the search clears it before it closes the dialog", async () => {
    await render();
    const search = $<HTMLInputElement>('input[aria-label="Search settings"]')!;
    await type(search, "font");
    await act(async () => {
      search.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
    });
    expect(search.value).toBe("");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("asks before resetting everything, and the reset still needs a Save", async () => {
    await render({ ...DEFAULT_SETTINGS, cursorStyle: "underline" });
    await click(button("Reset all to defaults…"));
    expect($(".settings-reset-confirm")?.textContent).toContain("Nothing changes until you save");
    await click(button("Cancel"));
    expect($(".settings-reset-confirm")).toBeNull();

    await click(button("Reset all to defaults…"));
    await click(button("Reset to defaults"));
    expect(onSaveSettings).not.toHaveBeenCalled();
    expect(status()).toBe("1 unsaved change");
  });

  it("is a labelled, movable dialog", async () => {
    await render();
    const dialog = $('[role="dialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe(
      "Settings"
    );
    expect(dialog.classList.contains("is-movable")).toBe(true);
  });
});
