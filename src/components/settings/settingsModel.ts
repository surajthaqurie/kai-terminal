import type { AnyShortcutId, FixedActionId, ShortcutActionId } from "../../services/shortcuts";
import {
  DEFAULT_FIXED_SHORTCUTS,
  FIXED_ACTION_LABELS,
  FIXED_SHORTCUT_HELP,
  SHORTCUT_ACTION_LABELS,
  platformLabel,
} from "../../services/shortcuts";
import {
  DEFAULT_SETTINGS,
  TERMINAL_LAYOUT_DEFAULTS,
  TERMINAL_LAYOUT_LIMITS,
} from "../../services/settingsService";
import { primaryFamily } from "../../services/systemFonts";
import { DEFAULT_THEME_ID, THEMES, themePreview } from "../../theme/registry";
import type { ThemeName, UserSettings } from "../../types/terminal";

/**
 * What the Settings dialog shows and checks, without React: the font, theme and editor lists,
 * the searchable rows, the shortcut groups and their filter, and how changes are counted and
 * validated. SettingsModal owns the form state and renders it; everything here is a pure function
 * of that state, so it is tested directly (settingsModel.test.ts).
 */

export type SettingsTab = "appearance" | "terminal" | "shell" | "shortcuts" | "updates";

/** The sections in the side navigation, in order (icons are added by the dialog). */
const SECTION_LABELS: Record<SettingsTab, string> = {
  appearance: "Appearance",
  terminal: "Font & display",
  shell: "Shell & tools",
  shortcuts: "Shortcuts",
  updates: "Updates & about",
};
export const sectionLabel = (id: SettingsTab) => SECTION_LABELS[id] ?? id;

// ——— Fonts, themes, editors ———
export const FONT_PRESETS = [
  {
    label: "JetBrains Mono — bundled (Default)",
    value: DEFAULT_SETTINGS.fontFamily,
  },
  {
    label: "Fira Code (Kali Linux)",
    value: '"Fira Code", monospace',
  },
  {
    label: "System Monospace (OS Default)",
    value:
      'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
  },
  {
    label: "DejaVu Sans Mono (Linux)",
    value: '"DejaVu Sans Mono", monospace',
  },
  {
    label: "Ubuntu Mono (Linux)",
    value: '"Ubuntu Mono", monospace',
  },
  {
    label: "Liberation Mono (Linux)",
    value: '"Liberation Mono", monospace',
  },
  {
    label: "Menlo, Monaco (macOS)",
    value: 'Menlo, Monaco, "Courier New", monospace',
  },
  {
    label: "Consolas (Windows)",
    value: 'Consolas, "Lucida Console", monospace',
  },
  {
    label: "JetBrains Mono (installed copy)",
    value: '"JetBrains Mono", monospace',
  },
  {
    label: "Cascadia Code",
    value: '"Cascadia Code", "Cascadia Mono", monospace',
  },
  {
    label: "Source Code Pro",
    value: '"Source Code Pro", monospace',
  },
  {
    label: "Inconsolata",
    value: "Inconsolata, monospace",
  },
];

/** Positions in FONT_PRESETS of the bundled default and the OS-default stack. */
export const BUNDLED_FONT_INDEX = 0;
export const SYSTEM_FONT_INDEX = 2;

/** Appearance swatches, derived from the theme registry (they cannot drift from the theme). */
export const THEME_OPTIONS: Array<{
  id: ThemeName;
  name: string;
  bg: string;
  fg: string;
  accent: string;
  colorScheme: "dark" | "light";
}> = THEMES.map((t) => ({
  id: t.id,
  colorScheme: t.colorScheme,
  name: t.id === DEFAULT_THEME_ID ? `${t.name} (Default)` : t.name,
  ...themePreview(t),
}));

export const EDITOR_PRESETS = [
  { label: "Auto-Detect (VS Code, Cursor, VSCodium, Sublime, Zed)", value: "" },
  { label: "Visual Studio Code (code)", value: "code" },
  { label: "Cursor (cursor)", value: "cursor" },
  { label: "Windsurf (windsurf)", value: "windsurf" },
  { label: "VSCodium (codium)", value: "codium" },
  { label: "Sublime Text (subl)", value: "subl" },
  { label: "Zed (zed)", value: "zed" },
  { label: "Neovim (nvim)", value: "nvim" },
  { label: "Vim (vim)", value: "vim" },
  { label: "Custom Command / Path...", value: "custom" },
];

/** The editor list entry for a saved editor path ("custom" for anything else). */
export function editorPresetFor(s: UserSettings): string {
  const currentEditor = (s.editorPath || "").trim();
  const matchedEditor = EDITOR_PRESETS.find((e) => e.value === currentEditor);
  return matchedEditor ? matchedEditor.value : currentEditor ? "custom" : "";
}

/**
 * The font list entry for a saved font family: the family itself when it is a preset or an
 * installed font, else "custom". An installed font matches by its first family, so
 * `Consolas, monospace` and `"Consolas", monospace` both select "Consolas".
 */
export function fontPresetFor(fontFamily: string, installedFonts: readonly string[]): string {
  const primary = primaryFamily(fontFamily).toLowerCase();
  const known =
    FONT_PRESETS.some((p) => p.value === fontFamily) ||
    installedFonts.some((n) => n.toLowerCase() === primary);
  return known ? fontFamily : "custom";
}

// ——— Settings search ———
/**
 * Every searchable setting: where it lives and the words that find it. The
 * settings search shows the rows whose words contain every word typed.
 */
export const SETTING_ROWS = [
  {
    id: "theme",
    section: "appearance",
    group: "Color theme",
    text: `color colour theme dark light ${THEMES.map((t) => t.name).join(" ")}`,
  },
  {
    id: "opacity",
    section: "appearance",
    group: "Window",
    text: "background opacity transparency transparent window",
  },
  {
    id: "cursorStyle",
    section: "appearance",
    group: "Window",
    text: "cursor style block bar underline",
  },
  { id: "cursorBlink", section: "appearance", group: "Window", text: "cursor blink blinking" },
  {
    id: "music",
    section: "appearance",
    group: "Music",
    text: "youtube music player song status bar",
  },
  {
    id: "font",
    section: "terminal",
    group: "Typeface",
    text: "font family typeface custom preview",
  },
  { id: "fontSize", section: "terminal", group: "Metrics", text: "font size text zoom" },
  { id: "lineHeight", section: "terminal", group: "Metrics", text: "line height spacing" },
  {
    id: "padding",
    section: "terminal",
    group: "Metrics",
    text: "padding margin horizontal vertical",
  },
  {
    id: "scrollback",
    section: "terminal",
    group: "Metrics",
    text: "scrollback buffer lines history memory",
  },
  {
    id: "defaultShell",
    section: "shell",
    group: "Shell",
    text: "default shell profile powershell bash zsh fish wsl cmd command prompt",
  },
  {
    id: "customShell",
    section: "shell",
    group: "Shell",
    text: "custom shell executable path binary",
  },
  {
    id: "skipProfile",
    section: "shell",
    group: "Shell",
    text: "skip shell profile scripts faster launch noprofile",
  },
  {
    id: "editor",
    section: "shell",
    group: "Code editor",
    text: "default code editor vs code cursor windsurf zed sublime vim neovim open project",
  },
  {
    id: "startup",
    section: "shell",
    group: "Startup",
    text: "open kai terminal at sign in startup login launch boot",
  },
  {
    id: "restore",
    section: "shell",
    group: "Startup",
    text: "restore previous session automatically tabs",
  },
  {
    id: "shortcuts",
    section: "shortcuts",
    group: "",
    text: "keyboard shortcuts keys bindings hotkeys",
  },
  {
    id: "about",
    section: "updates",
    group: "",
    text: "about version author published release kai",
  },
  {
    id: "autoUpdate",
    section: "updates",
    group: "Updates",
    text: "check for updates automatically auto update",
  },
  {
    id: "checkNow",
    section: "updates",
    group: "Updates",
    text: "check now updates download install upgrade",
  },
] as const satisfies ReadonlyArray<{
  id: string;
  section: SettingsTab;
  group: string;
  text: string;
}>;
export type RowId = (typeof SETTING_ROWS)[number]["id"];

export const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);

/**
 * The rows the settings search shows: those whose words, group or section contain every word
 * typed. The Shortcuts row also shows when any shortcut matches.
 */
export function matchingSettingRows(query: string, shortcutHitCount: number): Set<RowId> {
  const queryWords = words(query);
  const matches = (text: string) => {
    const hay = text.toLowerCase();
    return queryWords.every((w) => hay.includes(w));
  };
  return new Set<RowId>(
    SETTING_ROWS.filter(
      (r) =>
        matches(`${r.text} ${r.group} ${sectionLabel(r.section)}`) ||
        (r.id === "shortcuts" && shortcutHitCount > 0)
    ).map((r) => r.id)
  );
}

// ——— Changes and validation ———
/** How many settings differ between two (normalized) settings objects; each shortcut counts once. */
export function countChangedSettings(a: UserSettings, b: UserSettings): number {
  const same = (x: unknown, y: unknown) => JSON.stringify(x ?? null) === JSON.stringify(y ?? null);
  let n = 0;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]) as Set<keyof UserSettings>;
  for (const key of keys) {
    const x = a[key];
    const y = b[key];
    if (key === "keybindings" || key === "fixedKeybindings") {
      const xo = (x ?? {}) as unknown as Record<string, unknown>;
      const yo = (y ?? {}) as unknown as Record<string, unknown>;
      for (const k of new Set([...Object.keys(xo), ...Object.keys(yo)])) {
        if (!same(xo[k], yo[k])) n++;
      }
    } else if (!same(x, y)) {
      n++;
    }
  }
  return n;
}

/** A value outside what the setting accepts; Save waits until every one is fixed. */
export interface FieldError {
  section: SettingsTab;
  /** The input to focus from "Go to setting". */
  inputId: string;
  label: string;
  message: string;
}

const inRange = (v: number | undefined, min: number, max: number) =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

/** Values the form holds that Save would otherwise silently clamp or replace. */
export function settingsFieldErrors(form: UserSettings, customFont: boolean): FieldError[] {
  const errors: FieldError[] = [];
  const { padding, lineHeight } = TERMINAL_LAYOUT_LIMITS;
  if (customFont && !form.fontFamily.trim()) {
    errors.push({
      section: "terminal",
      inputId: "custom-font-input",
      label: "Custom font family",
      message: "Enter a font name, e.g. Hack, monospace.",
    });
  }
  if (!inRange(form.fontSize, 8, 36)) {
    errors.push({
      section: "terminal",
      inputId: "font-size-input",
      label: "Font size",
      message: "Font size must be between 8 and 36 px.",
    });
  }
  if (
    !inRange(form.lineHeight ?? TERMINAL_LAYOUT_DEFAULTS.lineHeight, lineHeight.min, lineHeight.max)
  ) {
    errors.push({
      section: "terminal",
      inputId: "line-height-input",
      label: "Line height",
      message: `Line height must be between ${lineHeight.min} and ${lineHeight.max}.`,
    });
  }
  for (const [axis, id, value] of [
    ["Horizontal", "padding-x-input", form.terminalPaddingX ?? TERMINAL_LAYOUT_DEFAULTS.paddingX],
    ["Vertical", "padding-y-input", form.terminalPaddingY ?? TERMINAL_LAYOUT_DEFAULTS.paddingY],
  ] as const) {
    if (!inRange(value, padding.min, padding.max) || !Number.isInteger(value)) {
      errors.push({
        section: "terminal",
        inputId: id,
        label: `${axis} padding`,
        message: `${axis} padding must be a whole number from ${padding.min} to ${padding.max} px.`,
      });
    }
  }
  if (!inRange(form.scrollback, 1000, 100000)) {
    errors.push({
      section: "terminal",
      inputId: "scrollback-input",
      label: "Scrollback",
      message: "Scrollback must be between 1,000 and 100,000 lines.",
    });
  }
  return errors;
}

// ——— Shortcuts ———
export const BINDING_LABELS: Record<AnyShortcutId, string> = {
  ...SHORTCUT_ACTION_LABELS,
  ...FIXED_ACTION_LABELS,
};

/** Grouped by what the key works on, so people find a shortcut by task. */
export const SHORTCUT_GROUPS: ReadonlyArray<{ heading: string; actions: AnyShortcutId[] }> = [
  {
    heading: "Tabs",
    actions: ["newTab", "closeTab", "nextTab", "prevTab"] satisfies ShortcutActionId[],
  },
  {
    heading: "Panes",
    actions: [
      "splitVertical",
      "splitHorizontal",
      "closePane",
      "nextPane",
      "prevPane",
    ] satisfies ShortcutActionId[],
  },
  {
    heading: "App",
    actions: ["commandPalette", "search", "settings"] satisfies ShortcutActionId[],
  },
  {
    heading: "Music",
    actions: [
      "toggleMusic",
      "musicPlayPause",
      "musicPrevious",
      "musicNext",
      "musicMute",
    ] satisfies ShortcutActionId[],
  },
  {
    heading: "Terminal keys",
    actions: Object.keys(FIXED_ACTION_LABELS) as FixedActionId[],
  },
];

export const isFixedAction = (action: AnyShortcutId): action is FixedActionId =>
  action in DEFAULT_FIXED_SHORTCUTS;

/** The keys the form binds to an action (a fixed one falls back to its default). */
export const bindingFor = (form: UserSettings, action: AnyShortcutId): string =>
  isFixedAction(action)
    ? (form.fixedKeybindings?.[action] ?? DEFAULT_FIXED_SHORTCUTS[action])
    : form.keybindings[action];

export const defaultBindingFor = (action: AnyShortcutId): string =>
  isFixedAction(action) ? DEFAULT_FIXED_SHORTCUTS[action] : DEFAULT_SETTINGS.keybindings[action];

const splitWords = (text: string) =>
  text
    .toLowerCase()
    .split(/[\s+/]+/)
    .filter(Boolean);

/**
 * The shortcut rows a filter shows. Typing a name ("music", "split pane") matches the START of
 * words in a row's name, keys or group, so "w" does not match "ne(w) tab". Typing a chord with
 * "+" ("Ctrl+Shift+W") matches rows whose keys are exactly that chord.
 */
export function shortcutsMatching(query: string, form: UserSettings, isMac: boolean) {
  const filterWords = splitWords(query);
  const filterIsChord = query.includes("+");
  const rowMatches = (label: string, keys: string, group: string) => {
    if (filterWords.length === 0) return true;
    if (filterIsChord) {
      const keyWords = splitWords(keys);
      return filterWords.every((w) => keyWords.includes(w));
    }
    const all = splitWords(`${label} ${keys} ${group}`);
    return filterWords.every((w) => all.some((t) => t.startsWith(w)));
  };
  const groups = SHORTCUT_GROUPS.map((g) => ({
    ...g,
    actions: g.actions.filter((a) =>
      rowMatches(
        BINDING_LABELS[a],
        // Both spellings, so "alt" finds a row that shows "Option" on macOS.
        `${platformLabel(bindingFor(form, a) || "", isMac)} ${bindingFor(form, a) || ""}`,
        g.heading
      )
    ),
  })).filter((g) => g.actions.length > 0);
  const help = FIXED_SHORTCUT_HELP.filter((row) =>
    rowMatches(row.label, isMac ? row.keys.replace(/Ctrl/g, "Cmd") : row.keys, "other built-in")
  );
  return { groups, help, filtering: filterWords.length > 0 };
}
