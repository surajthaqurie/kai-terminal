import { describe, expect, it } from "vitest";
import {
  BINDING_LABELS,
  FONT_PRESETS,
  SETTING_ROWS,
  SHORTCUT_GROUPS,
  bindingFor,
  defaultBindingFor,
  editorPresetFor,
  fontPresetFor,
  matchingSettingRows,
  sectionLabel,
  shortcutsMatching,
} from "../components/settings/settingsModel";
import { DEFAULT_SETTINGS } from "../services/settingsService";
import { DEFAULT_FIXED_SHORTCUTS } from "../services/shortcuts";
import type { UserSettings } from "../types/terminal";

/**
 * The Settings dialog's model (Phase 5: lifted out of SettingsModal): font / editor list matching,
 * the settings search, and the shortcut filter. The dialog's behaviour with them is covered by
 * settingsModal.test.tsx; these pin the decisions themselves.
 */
const form = (patch: Partial<UserSettings> = {}): UserSettings => ({
  ...DEFAULT_SETTINGS,
  ...patch,
});

describe("font and editor list entries", () => {
  it("a preset or an installed font selects its entry; anything else is custom", () => {
    expect(fontPresetFor(DEFAULT_SETTINGS.fontFamily, [])).toBe(DEFAULT_SETTINGS.fontFamily);
    expect(fontPresetFor(FONT_PRESETS[7].value, [])).toBe(FONT_PRESETS[7].value);
    expect(fontPresetFor("Hack, monospace", [])).toBe("custom");
    // An installed font matches by its first family, however it is quoted or cased.
    expect(fontPresetFor('"hack", monospace', ["Hack"])).toBe('"hack", monospace');
    expect(fontPresetFor("Hackerman, monospace", ["Hack"])).toBe("custom");
  });

  it("a saved editor selects its entry; an unknown one is custom; none is auto-detect", () => {
    expect(editorPresetFor(form({ editorPath: "cursor" }))).toBe("cursor");
    expect(editorPresetFor(form({ editorPath: "  zed " }))).toBe("zed");
    expect(editorPresetFor(form({ editorPath: "/opt/editor" }))).toBe("custom");
    expect(editorPresetFor(form({ editorPath: "" }))).toBe("");
  });
});

describe("settings search", () => {
  it("shows the rows containing every word typed, in any section", () => {
    expect([...matchingSettingRows("scrollback", 0)]).toEqual(["scrollback"]);
    expect([...matchingSettingRows("cursor blink", 0)]).toEqual(["cursorBlink"]);
    // A section name finds every row in it.
    const shell = [...matchingSettingRows("shell & tools", 0)];
    expect(shell.sort()).toEqual(
      SETTING_ROWS.filter((r) => r.section === "shell")
        .map((r) => r.id)
        .sort()
    );
    expect(matchingSettingRows("nothing-like-this", 0).size).toBe(0);
  });

  it("lists the Shortcuts row when a shortcut matches, even if its own words do not", () => {
    expect(matchingSettingRows("split", 0).has("shortcuts")).toBe(false);
    expect(matchingSettingRows("split", 2).has("shortcuts")).toBe(true);
  });

  it("labels every section", () => {
    for (const row of SETTING_ROWS) expect(sectionLabel(row.section)).not.toBe(row.section);
  });
});

describe("shortcut filter", () => {
  const ids = (q: string, f = form(), mac = false) =>
    shortcutsMatching(q, f, mac).groups.flatMap((g) => g.actions);

  it("shows everything with no filter", () => {
    const all = shortcutsMatching("", form(), false);
    expect(all.filtering).toBe(false);
    expect(all.groups.map((g) => g.heading)).toEqual(SHORTCUT_GROUPS.map((g) => g.heading));
  });

  it("matches the start of words in the name, keys or group", () => {
    expect(ids("music")).toContain("musicNext");
    expect(ids("split")).toEqual(["splitVertical", "splitHorizontal"]);
    // "w" is not the start of a word in "New tab".
    expect(ids("w")).not.toContain("newTab");
  });

  it("a chord matches the rows bound to exactly that chord, the form's not the defaults", () => {
    const chord = DEFAULT_SETTINGS.keybindings.newTab;
    expect(ids(chord)).toContain("newTab");
    const rebound = form({ keybindings: { ...DEFAULT_SETTINGS.keybindings, newTab: "Ctrl+F9" } });
    expect(ids("Ctrl+F9", rebound)).toEqual(["newTab"]);
    expect(ids(chord, rebound)).not.toContain("newTab");
  });

  it("finds a macOS row by either spelling of its modifier", () => {
    const withAlt = form({ keybindings: { ...DEFAULT_SETTINGS.keybindings, newTab: "Alt+F9" } });
    expect(ids("option", withAlt, true)).toContain("newTab");
    expect(ids("alt", withAlt, true)).toContain("newTab");
  });

  it("reads fixed shortcuts from the form, falling back to their defaults", () => {
    const fixed = Object.keys(DEFAULT_FIXED_SHORTCUTS)[0] as keyof typeof DEFAULT_FIXED_SHORTCUTS;
    expect(bindingFor(form({ fixedKeybindings: undefined }), fixed)).toBe(
      DEFAULT_FIXED_SHORTCUTS[fixed]
    );
    expect(defaultBindingFor(fixed)).toBe(DEFAULT_FIXED_SHORTCUTS[fixed]);
    expect(defaultBindingFor("newTab")).toBe(DEFAULT_SETTINGS.keybindings.newTab);
    expect(BINDING_LABELS[fixed]).toBeTruthy();
  });
});
