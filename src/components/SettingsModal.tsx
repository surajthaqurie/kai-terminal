import { windowTransparencySupported } from "../services/windowOpacity";
import { FC, Fragment, useEffect, useId, useState, type ReactNode } from "react";
import { ESCAPE_OWNER_ATTR, useModalBehavior } from "../hooks/useModalBehavior";
import { useBackdropDismiss } from "../hooks/useBackdropDismiss";
import { useDraggableDialog } from "../hooks/useDraggableDialog";
import {
  UserSettings,
  ShellProfile,
  ThemeName,
  CursorStyle,
  KeybindingsConfig,
} from "../types/terminal";
import {
  DEFAULT_SETTINGS,
  SettingsService,
  TERMINAL_LAYOUT_DEFAULTS,
  TERMINAL_LAYOUT_LIMITS,
} from "../services/settingsService";
import { DEFAULT_THEME_ID, THEMES, themePreview } from "../theme/registry";
import { applyThemeToDocument } from "../theme/applyTheme";
import { Badge, Kbd } from "./ui";
import {
  SHORTCUT_ACTION_LABELS,
  FIXED_ACTION_LABELS,
  DEFAULT_FIXED_SHORTCUTS,
  AnyShortcutId,
  FixedActionId,
  ShortcutActionId,
  findConflicts,
  findReservedConflicts,
  validateBinding,
  validateFixedBinding,
  isMacPlatform,
  platformLabel,
  FIXED_SHORTCUT_HELP,
  eventToBindingString,
} from "../services/shortcuts";
import {
  AlertCircle,
  ArrowUpCircle,
  Check,
  Download,
  ExternalLink,
  Keyboard,
  Palette,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Terminal,
  Type,
  X,
} from "lucide-react";
import { APP_VERSION_FALLBACK } from "../services/updateService";
import type { UpdateCheckResult, UpdateDownloadState } from "../services/updateService";
import { UpdateProgressBar, describeUpdateStep } from "./UpdateProgressBar";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import {
  installedFontStack,
  listInstalledMonospaceFonts,
  primaryFamily,
} from "../services/systemFonts";

const BINDING_LABELS: Record<AnyShortcutId, string> = {
  ...SHORTCUT_ACTION_LABELS,
  ...FIXED_ACTION_LABELS,
};

export type SettingsTab = "appearance" | "terminal" | "shell" | "shortcuts" | "updates";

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
const BUNDLED_FONT_INDEX = 0;
const SYSTEM_FONT_INDEX = 2;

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
function editorPresetFor(s: UserSettings): string {
  const currentEditor = (s.editorPath || "").trim();
  const matchedEditor = EDITOR_PRESETS.find((e) => e.value === currentEditor);
  return matchedEditor ? matchedEditor.value : currentEditor ? "custom" : "";
}

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  settings: UserSettings;
  onSaveSettings: (newSettings: UserSettings) => void;
  shells: ShellProfile[];
  appVersion?: string;
  updateInfo?: UpdateCheckResult | null;
  isCheckingUpdates?: boolean;
  updateDownload?: UpdateDownloadState | null;
  onCheckUpdates?: () => void;
  onViewUpdate?: () => void;
  onDownloadAndInstall?: () => void;
  /** Tab to show when the dialog opens; without it the last tab is kept. */
  initialTab?: SettingsTab;
}

/** The sections in the side navigation, in order. */
const SECTIONS: Array<{ id: SettingsTab; label: string; icon: typeof Palette }> = [
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "terminal", label: "Font & display", icon: Type },
  { id: "shell", label: "Shell & tools", icon: Terminal },
  { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
  { id: "updates", label: "Updates & about", icon: ArrowUpCircle },
];
const sectionLabel = (id: SettingsTab) => SECTIONS.find((s) => s.id === id)?.label ?? id;

/**
 * Every searchable setting: where it lives and the words that find it. The
 * settings search shows the rows whose words contain every word typed.
 */
const SETTING_ROWS = [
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
type RowId = (typeof SETTING_ROWS)[number]["id"];

const words = (text: string) => text.toLowerCase().split(/\s+/).filter(Boolean);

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
interface FieldError {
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

/** On / off control drawn as a switch (a real `role="switch"` button). */
function Switch({
  checked,
  onChange,
  label,
  describedBy,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  describedBy?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="switch"
      aria-checked={checked}
      aria-label={label}
      aria-describedby={describedBy}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-thumb" aria-hidden="true" />
    </button>
  );
}

/** One setting: its name and help on the left, its control on the right. */
function SettingRow({
  title,
  help,
  htmlFor,
  helpId,
  error,
  errorId,
  stacked,
  children,
}: {
  title: string;
  help?: ReactNode;
  /** The control's id, so the title is its label. */
  htmlFor?: string;
  helpId?: string;
  error?: string;
  errorId?: string;
  /** The control takes the full width under the label (font family, theme…). */
  stacked?: boolean;
  children: ReactNode;
}) {
  return (
    <div className={`set-row${stacked ? " is-stacked" : ""}${error ? " is-invalid" : ""}`}>
      <div className="set-row-label">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="set-row-title">
            {title}
          </label>
        ) : (
          <span className="set-row-title">{title}</span>
        )}
        {help && (
          <span id={helpId} className="set-row-help">
            {help}
          </span>
        )}
      </div>
      <div className="set-row-control">
        {children}
        {error && (
          <p id={errorId} className="error-text set-row-error" role="alert">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

export const SettingsModal: FC<SettingsModalProps> = ({
  isOpen,
  onClose,
  settings,
  onSaveSettings,
  shells,
  appVersion = APP_VERSION_FALLBACK,
  updateInfo = null,
  isCheckingUpdates = false,
  updateDownload = null,
  onCheckUpdates,
  onViewUpdate,
  onDownloadAndInstall,
  initialTab,
}) => {
  const dialogRef = useModalBehavior(isOpen, () => handleCancel());
  // Same size and placement as the other large dialogs, and movable like them.
  useDraggableDialog(dialogRef, "kai.settings.placement", isOpen);
  const backdrop = useBackdropDismiss(() => handleCancel());
  const titleId = useId();
  const [formData, setFormData] = useState<UserSettings>(settings);
  // What "unsaved changes" are measured against: the settings as last saved.
  const [baseline, setBaseline] = useState<UserSettings>(settings);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab ?? "appearance");
  // Opened on a specific tab (e.g. from the palette's Keyboard Shortcuts).
  useEffect(() => {
    if (isOpen && initialTab) setActiveTab(initialTab);
  }, [isOpen, initialTab]);
  const [selectedFontPreset, setSelectedFontPreset] = useState<string>("custom");
  // Monospace families installed on this PC (desktop app); loaded once.
  const [installedFonts, setInstalledFonts] = useState<string[]>([]);
  const [selectedEditorPreset, setSelectedEditorPreset] = useState<string>("");
  const [recordingAction, setRecordingAction] = useState<string | null>(null);
  // Filter box above the shortcut list: the list is long, so find one by name or key.
  const [shortcutFilter, setShortcutFilter] = useState("");
  const [bindingErrors, setBindingErrors] = useState<Record<string, string>>({});
  // Search across every section (header box).
  const [settingsQuery, setSettingsQuery] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  /** Shown as "Saved" in the footer until the next change. */
  const [justSaved, setJustSaved] = useState(false);
  const isMac = isMacPlatform();

  useEffect(() => {
    setFormData(settings);
    setBaseline(settings);
    setBindingErrors({});
    setSelectedEditorPreset(editorPresetFor(settings));
    if (!isOpen) {
      setSettingsQuery("");
      setConfirmReset(false);
      setJustSaved(false);
    }
  }, [settings, isOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let live = true;
    void listInstalledMonospaceFonts().then((names) => {
      if (live) setInstalledFonts(names);
    });
    return () => {
      live = false;
    };
  }, [isOpen]);

  // Which font-list entry the saved font family corresponds to (else "custom").
  // An installed font matches by its first family, so `Consolas, monospace`
  // and `"Consolas", monospace` both select "Consolas".
  useEffect(() => {
    const primary = primaryFamily(settings.fontFamily).toLowerCase();
    const known =
      FONT_PRESETS.some((p) => p.value === settings.fontFamily) ||
      installedFonts.some((n) => n.toLowerCase() === primary);
    setSelectedFontPreset(known ? settings.fontFamily : "custom");
  }, [settings.fontFamily, installedFonts, isOpen]);

  // Live theme preview while choosing a theme in Settings. The cleanup puts the
  // SAVED theme back whenever the preview ends, however the dialog closes
  // (Cancel, X, backdrop, Escape, or the Settings shortcut, which used to skip
  // the old cancel handler and leave a previewed theme applied). On Save the
  // new theme is applied by the config hook in the same commit.
  useEffect(() => {
    if (!isOpen) return;
    const saved = settings.theme;
    if (formData.theme) applyThemeToDocument(formData.theme);
    return () => applyThemeToDocument(saved);
  }, [formData.theme, isOpen, settings.theme]);

  const handleCancel = () => onClose();

  if (!isOpen) return null;

  const conflicts = findConflicts(formData.keybindings, formData.fixedKeybindings);
  const conflictedActions = new Set<AnyShortcutId>(conflicts.flatMap((c) => c.actions));
  // Combos the app handles itself would never reach a user binding.
  const reservedConflicts = findReservedConflicts(formData.keybindings);
  const reservedFor = new Map<AnyShortcutId, string>(
    reservedConflicts.map((c) => [c.action, c.reservedFor])
  );

  const isFixedAction = (action: AnyShortcutId): action is FixedActionId =>
    action in DEFAULT_FIXED_SHORTCUTS;
  const bindingFor = (action: AnyShortcutId): string =>
    isFixedAction(action)
      ? (formData.fixedKeybindings?.[action] ?? DEFAULT_FIXED_SHORTCUTS[action])
      : formData.keybindings[action];

  // Grouped by what the key works on, so people find a shortcut by task.
  const bindingGroups: Array<{ heading: string; actions: AnyShortcutId[] }> = [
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
  // Typing a name ("music", "split pane") matches the START of words in a row's
  // name, keys or group, so "w" does not match "ne(w) tab". Typing a chord with
  // "+" ("Ctrl+Shift+W") matches rows whose keys are exactly that chord.
  const splitWords = (text: string) =>
    text
      .toLowerCase()
      .split(/[\s+/]+/)
      .filter(Boolean);
  const shortcutsMatching = (query: string) => {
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
    const groups = bindingGroups
      .map((g) => ({
        ...g,
        actions: g.actions.filter((a) =>
          rowMatches(
            BINDING_LABELS[a],
            // Both spellings, so "alt" finds a row that shows "Option" on macOS.
            `${platformLabel(bindingFor(a) || "", isMac)} ${bindingFor(a) || ""}`,
            g.heading
          )
        ),
      }))
      .filter((g) => g.actions.length > 0);
    const help = FIXED_SHORTCUT_HELP.filter((row) =>
      rowMatches(row.label, isMac ? row.keys.replace(/Ctrl/g, "Cmd") : row.keys, "other built-in")
    );
    return { groups, help, filtering: filterWords.length > 0 };
  };
  const {
    groups: visibleGroups,
    help: visibleHelp,
    filtering: shortcutFiltering,
  } = shortcutsMatching(shortcutFilter);
  const defaultFor = (action: AnyShortcutId): string =>
    isFixedAction(action) ? DEFAULT_FIXED_SHORTCUTS[action] : DEFAULT_SETTINGS.keybindings[action];
  const isCustomised = (action: AnyShortcutId) => bindingFor(action) !== defaultFor(action);
  // Name the other action so a conflict says what to change, not just that one exists.
  const conflictPartners = (action: AnyShortcutId): string =>
    conflicts
      .filter((c) => c.actions.includes(action))
      .flatMap((c) => c.actions.filter((a) => a !== action))
      .map((a) => `"${BINDING_LABELS[a]}"`)
      .join(", ");

  const update = (patch: Partial<UserSettings>) => {
    setJustSaved(false);
    setFormData((prev) => ({ ...prev, ...patch }));
  };

  const handleBindingChange = (action: AnyShortcutId, value: string) => {
    let err: string | null;
    if (isFixedAction(action)) {
      update({
        fixedKeybindings: {
          ...DEFAULT_FIXED_SHORTCUTS,
          ...formData.fixedKeybindings,
          [action]: value,
        },
      });
      err = validateFixedBinding(action, value);
    } else {
      const next: KeybindingsConfig = {
        ...formData.keybindings,
        [action]: value,
      };
      update({ keybindings: next });
      err = validateBinding(value);
    }
    setBindingErrors((prev) => {
      const copy = { ...prev };
      if (err) copy[action] = err;
      else delete copy[action];
      return copy;
    });
  };

  /** Puts one shortcut back to its default and clears any error it showed. */
  const handleResetOne = (action: AnyShortcutId) => {
    handleBindingChange(action, defaultFor(action));
    setRecordingAction(null);
  };

  const handleResetBindings = () => {
    update({
      keybindings: { ...DEFAULT_SETTINGS.keybindings },
      fixedKeybindings: { ...DEFAULT_FIXED_SHORTCUTS },
    });
    setBindingErrors({});
    setRecordingAction(null);
  };

  const handleFontPresetChange = (val: string) => {
    setSelectedFontPreset(val);
    if (val !== "custom") update({ fontFamily: val });
  };

  // Themed font list (a native <select> popup is drawn by the OS and ignores
  // the theme). With the installed list available it is: bundled font, every
  // monospace font on this PC, the OS default, Custom. Without it (browser,
  // or the OS could not be asked) it falls back to the built-in presets.
  const selectedFontIndex = FONT_PRESETS.findIndex((p) => p.value === selectedFontPreset);
  const selectedPrimary = primaryFamily(selectedFontPreset).toLowerCase();
  const isSelectedInstalled = (name: string) =>
    selectedFontPreset !== "custom" && name.toLowerCase() === selectedPrimary;
  const selectedInstalledFont = installedFonts.find(isSelectedInstalled);
  const selectedFontLabel =
    selectedFontIndex >= 0 && !selectedInstalledFont
      ? FONT_PRESETS[selectedFontIndex].label
      : (selectedInstalledFont ?? "Custom Font Name / Stack...");
  const presetEntry = (i: number): MenuEntry => ({
    id: `font-${i}`,
    label: FONT_PRESETS[i].label,
    labelStyle: { fontFamily: FONT_PRESETS[i].value },
    checked: i === selectedFontIndex && !selectedInstalledFont,
    onSelect: () => handleFontPresetChange(FONT_PRESETS[i].value),
  });
  const customEntry: MenuEntry = {
    kind: "item",
    id: "font-custom",
    label: "Custom Font Name / Stack...",
    checked: selectedFontIndex < 0 && !selectedInstalledFont,
    onSelect: () => handleFontPresetChange("custom"),
  };
  const fontMenuEntries: MenuEntry[] =
    installedFonts.length > 0
      ? [
          { kind: "heading", id: "fonts-bundled", label: "Bundled" },
          presetEntry(BUNDLED_FONT_INDEX),
          { kind: "heading", id: "fonts-installed", label: "Installed on this PC" },
          ...installedFonts.map((name): MenuEntry => ({
            id: `installed-${name}`,
            label: name,
            labelStyle: { fontFamily: installedFontStack(name) },
            checked: isSelectedInstalled(name),
            onSelect: () => handleFontPresetChange(installedFontStack(name)),
          })),
          { kind: "heading", id: "fonts-system", label: "System" },
          presetEntry(SYSTEM_FONT_INDEX),
          { kind: "separator", id: "fonts-sep" },
          customEntry,
        ]
      : [
          { kind: "heading", id: "fonts-system", label: "System Monospace Fonts" },
          ...FONT_PRESETS.slice(0, 6).map((_, i) => presetEntry(i)),
          { kind: "heading", id: "fonts-popular", label: "Popular Coding Fonts" },
          ...FONT_PRESETS.slice(6).map((_, i) => presetEntry(i + 6)),
          { kind: "separator", id: "fonts-sep" },
          customEntry,
        ];

  const handleEditorPresetChange = (val: string) => {
    setSelectedEditorPreset(val);
    if (val !== "custom") update({ editorPath: val });
  };

  const handleShortcutKeyDown = (action: AnyShortcutId, e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      setRecordingAction(null);
      return;
    }
    if (e.key === "Backspace" || e.key === "Delete") {
      handleBindingChange(action, "");
      return;
    }
    const captured = eventToBindingString(e.nativeEvent, isMac);
    if (captured) {
      e.preventDefault();
      e.stopPropagation();
      handleBindingChange(action, captured);
      setRecordingAction(null);
    }
  };

  // ——— Changes, errors and saving ———
  const fieldErrors = settingsFieldErrors(formData, selectedFontPreset === "custom");
  const errorFor = (inputId: string) => fieldErrors.find((e) => e.inputId === inputId)?.message;
  const bindingProblemCount =
    Object.keys(bindingErrors).length + conflicts.length + reservedConflicts.length;
  const errorCount = fieldErrors.length + bindingProblemCount;
  const changeCount = countChangedSettings(
    SettingsService.normalize(formData),
    SettingsService.normalize(baseline)
  );
  const dirty = changeCount > 0;
  const canSave = dirty && errorCount === 0;

  const handleSave = () => {
    if (!canSave) return;
    const normalized = SettingsService.normalize(formData);
    SettingsService.saveSettings(normalized);
    onSaveSettings(normalized);
    setFormData(normalized);
    setBaseline(normalized);
    setRecordingAction(null);
    setJustSaved(true);
  };

  /** Throws away the unsaved changes (the dialog stays open). */
  const handleDiscard = () => {
    setFormData(baseline);
    setBindingErrors({});
    setRecordingAction(null);
    setSelectedEditorPreset(editorPresetFor(baseline));
    const primary = primaryFamily(baseline.fontFamily).toLowerCase();
    const known =
      FONT_PRESETS.some((p) => p.value === baseline.fontFamily) ||
      installedFonts.some((n) => n.toLowerCase() === primary);
    setSelectedFontPreset(known ? baseline.fontFamily : "custom");
  };

  /** Every setting back to its default in the form; nothing changes until Save. */
  const handleReset = () => {
    setJustSaved(false);
    setFormData(DEFAULT_SETTINGS);
    setBindingErrors({});
    const matchedFont = FONT_PRESETS.find((p) => p.value === DEFAULT_SETTINGS.fontFamily);
    setSelectedFontPreset(matchedFont ? matchedFont.value : "custom");
    setSelectedEditorPreset("");
    setRecordingAction(null);
    setConfirmReset(false);
  };

  /** Show a section (and leave the search); optionally focus one of its fields. */
  const goTo = (section: SettingsTab, inputId?: string) => {
    setSettingsQuery("");
    setActiveTab(section);
    if (inputId) setTimeout(() => document.getElementById(inputId)?.focus(), 0);
  };

  // ——— Settings search ———
  const queryWords = words(settingsQuery);
  const searching = queryWords.length > 0;
  const shortcutHits = searching ? shortcutsMatching(settingsQuery) : null;
  const shortcutHitCount = shortcutHits
    ? shortcutHits.groups.reduce((n, g) => n + g.actions.length, 0) + shortcutHits.help.length
    : 0;
  const rowMatches = (text: string) => {
    const hay = text.toLowerCase();
    return queryWords.every((w) => hay.includes(w));
  };
  const matchedRows = new Set<RowId>(
    SETTING_ROWS.filter(
      (r) =>
        rowMatches(`${r.text} ${r.group} ${sectionLabel(r.section)}`) ||
        (r.id === "shortcuts" && shortcutHitCount > 0)
    ).map((r) => r.id)
  );
  /** Whether a row is on screen: every row of the open section, or the search matches. */
  const on = (id: RowId) =>
    searching
      ? matchedRows.has(id)
      : SETTING_ROWS.some((r) => r.id === id && r.section === activeTab);
  const groupOn = (section: SettingsTab, group: string) =>
    SETTING_ROWS.some((r) => r.section === section && r.group === group && on(r.id));
  const sectionOn = (section: SettingsTab) =>
    searching
      ? SETTING_ROWS.some((r) => r.section === section && matchedRows.has(r.id))
      : activeTab === section;
  const noResults = searching && matchedRows.size === 0;

  const onNavKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = SECTIONS.length - 1;
    const next =
      e.key === "ArrowDown"
        ? (index + 1) % SECTIONS.length
        : e.key === "ArrowUp"
          ? (index - 1 + SECTIONS.length) % SECTIONS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? last
              : -1;
    if (next < 0) return;
    e.preventDefault();
    goTo(SECTIONS[next].id);
    const buttons =
      e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[next]?.focus();
  };

  const onDialogKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Ctrl+S / Cmd+S saves (a shortcut being recorded takes its own keys first).
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "s") {
      if (recordingAction) return;
      e.preventDefault();
      handleSave();
    }
  };

  const currentOpacityPercent = Math.round((formData.opacity ?? 1.0) * 100);
  const sectionHeading = (section: SettingsTab) =>
    searching ? <h4 className="settings-result-heading">{sectionLabel(section)}</h4> : null;
  const groupTitle = (section: SettingsTab, group: string) =>
    groupOn(section, group) ? <div className="settings-group-title">{group}</div> : null;

  const footerStatus = () => {
    if (errorCount > 0) {
      return (
        <Badge tone="danger">
          Fix {errorCount === 1 ? "1 error" : `${errorCount} errors`} to save
        </Badge>
      );
    }
    if (dirty) {
      return (
        <Badge tone="warning">
          {changeCount === 1 ? "1 unsaved change" : `${changeCount} unsaved changes`}
        </Badge>
      );
    }
    if (justSaved) {
      return (
        <span className="settings-saved" role="status">
          <Check size={14} aria-hidden="true" />
          Saved
        </span>
      );
    }
    return <span className="settings-footer-hint">No unsaved changes</span>;
  };

  return (
    <div className="modal-backdrop" {...backdrop}>
      <div
        className="settings-modal settings-tabs-modal settings-main"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={onDialogKeyDown}
      >
        <div className="modal-header settings-header">
          <div className="settings-titles">
            <h3 id={titleId}>Settings</h3>
            <p className="settings-subtitle">Theme changes preview live. Save to keep them.</p>
          </div>
          <div className="settings-search">
            <Search size={14} className="settings-search-icon" aria-hidden="true" />
            <input
              type="search"
              className="text-input settings-search-input"
              placeholder="Search settings"
              aria-label="Search settings"
              value={settingsQuery}
              spellCheck={false}
              onChange={(e) => setSettingsQuery(e.target.value)}
              {...{ [ESCAPE_OWNER_ATTR]: settingsQuery ? "true" : undefined }}
              onKeyDown={(e) => {
                // Escape clears the search first; the next Escape closes the dialog.
                if (e.key === "Escape" && settingsQuery) {
                  e.preventDefault();
                  setSettingsQuery("");
                }
              }}
            />
          </div>
          <button
            type="button"
            className="btn-close"
            onClick={handleCancel}
            title="Close (Esc)"
            aria-label="Close settings"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        <div className="settings-layout">
          <div
            className="settings-nav"
            role="tablist"
            aria-orientation="vertical"
            aria-label="Settings sections"
          >
            {SECTIONS.map((s, i) => {
              const Icon = s.icon;
              const selected = !searching && activeTab === s.id;
              return (
                <Fragment key={s.id}>
                  {s.id === "updates" && <div className="settings-nav-sep" aria-hidden="true" />}
                  <button
                    type="button"
                    id={`settings-tab-${s.id}`}
                    className={`settings-nav-btn${selected ? " active" : ""}`}
                    role="tab"
                    aria-selected={selected}
                    aria-controls="settings-panel"
                    tabIndex={activeTab === s.id ? 0 : -1}
                    onClick={() => goTo(s.id)}
                    onKeyDown={(e) => onNavKeyDown(e, i)}
                  >
                    <Icon size={15} aria-hidden="true" />
                    <span>{s.label}</span>
                    {s.id === "updates" && updateInfo?.updateAvailable && (
                      <span className="settings-nav-dot" role="img" aria-label="Update available" />
                    )}
                  </button>
                </Fragment>
              );
            })}
          </div>

          <div
            id="settings-panel"
            className="modal-body settings-content"
            role="tabpanel"
            aria-labelledby={searching ? undefined : `settings-tab-${activeTab}`}
            aria-label={searching ? `Settings matching ${settingsQuery.trim()}` : undefined}
          >
            {fieldErrors.length > 0 && (
              <div className="settings-callout" role="alert">
                <AlertCircle size={16} aria-hidden="true" />
                <div className="settings-callout-text">
                  <strong>
                    {fieldErrors.length === 1
                      ? "1 setting needs fixing before you can save"
                      : `${fieldErrors.length} settings need fixing before you can save`}
                  </strong>
                  {fieldErrors.map((err) => (
                    <span key={err.inputId}>
                      {sectionLabel(err.section)} → {err.message}
                    </span>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn-secondary btn-small"
                  onClick={() => goTo(fieldErrors[0].section, fieldErrors[0].inputId)}
                >
                  Go to setting
                </button>
              </div>
            )}

            {noResults && (
              <p className="settings-empty" role="status">
                No settings match “{settingsQuery.trim()}”.
              </p>
            )}

            {/* 1. APPEARANCE */}
            {sectionOn("appearance") && (
              <section className="settings-tab-panel" aria-label="Appearance">
                {sectionHeading("appearance")}
                {groupTitle("appearance", "Color theme")}
                {on("theme") && (
                  <div className="theme-selector-grid" role="group" aria-label="Color theme">
                    {THEME_OPTIONS.map((theme) => {
                      const isSelected = formData.theme === theme.id;
                      return (
                        <button
                          key={theme.id}
                          type="button"
                          className={`theme-card ${isSelected ? "selected" : ""}`}
                          aria-pressed={isSelected}
                          onClick={() => update({ theme: theme.id })}
                        >
                          <div
                            className="theme-card-preview"
                            style={{ backgroundColor: theme.bg, color: theme.fg }}
                            aria-hidden="true"
                          >
                            <span>
                              <span style={{ color: theme.accent }}>$</span> kai dev
                            </span>
                            <span style={{ color: theme.accent }}>~/src</span>
                          </div>
                          <span className="theme-card-name">
                            <span className="theme-card-label">{theme.name}</span>
                            {theme.colorScheme === "light" && <Badge>Light</Badge>}
                            {isSelected && (
                              <Check size={13} className="theme-card-check" aria-hidden="true" />
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {groupTitle("appearance", "Window")}
                {groupOn("appearance", "Window") && (
                  <div className="settings-group">
                    {on("opacity") && (
                      <SettingRow
                        title="Background opacity"
                        htmlFor="terminal-opacity-slider"
                        help={
                          windowTransparencySupported()
                            ? "Lets the desktop show through behind the terminal and the window."
                            : "Fades the terminal background (on macOS and in a browser only the terminal fades)."
                        }
                      >
                        <div className="settings-range">
                          <input
                            id="terminal-opacity-slider"
                            type="range"
                            className="slider-input"
                            min={20}
                            max={100}
                            step={1}
                            value={currentOpacityPercent}
                            onChange={(e) => update({ opacity: parseInt(e.target.value) / 100 })}
                          />
                          <output htmlFor="terminal-opacity-slider">
                            {currentOpacityPercent}%
                          </output>
                        </div>
                      </SettingRow>
                    )}
                    {on("cursorStyle") && (
                      <SettingRow title="Cursor style">
                        <div className="settings-seg" role="group" aria-label="Cursor style">
                          {(
                            [
                              ["block", "Block"],
                              ["bar", "Bar"],
                              ["underline", "Underline"],
                            ] as Array<[CursorStyle, string]>
                          ).map(([value, label]) => (
                            <button
                              key={value}
                              type="button"
                              aria-pressed={(formData.cursorStyle || "block") === value}
                              onClick={() => update({ cursorStyle: value })}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      </SettingRow>
                    )}
                    {on("cursorBlink") && (
                      <SettingRow title="Cursor blink">
                        <Switch
                          label="Cursor blink"
                          checked={Boolean(formData.cursorBlink)}
                          onChange={(v) => update({ cursorBlink: v })}
                        />
                      </SettingRow>
                    )}
                  </div>
                )}

                {groupTitle("appearance", "Music")}
                {on("music") && (
                  <div className="settings-group">
                    <SettingRow
                      title="YouTube music player"
                      help="Shows the music player in the status bar."
                      helpId="music-player-help"
                    >
                      <Switch
                        label="YouTube music player"
                        describedBy="music-player-help"
                        checked={Boolean(formData.showMusicPlayer)}
                        onChange={(v) => update({ showMusicPlayer: v })}
                      />
                    </SettingRow>
                  </div>
                )}
              </section>
            )}

            {/* 2. FONT & DISPLAY */}
            {sectionOn("terminal") && (
              <section className="settings-tab-panel" aria-label="Font & display">
                {sectionHeading("terminal")}
                {groupTitle("terminal", "Typeface")}
                {on("font") && (
                  <div className="settings-group">
                    <SettingRow title="Font family" htmlFor="font-preset-select" stacked>
                      <PopupMenu
                        label="Font family"
                        className="font-select"
                        menuClassName="font-select-menu"
                        trigger={({ open, toggle, props }) => (
                          <button
                            id="font-preset-select"
                            type="button"
                            className="select-input modal-input font-select-trigger"
                            aria-expanded={open}
                            aria-haspopup={props["aria-haspopup"]}
                            aria-controls={props["aria-controls"]}
                            onKeyDown={props.onKeyDown}
                            onClick={toggle}
                          >
                            {selectedFontLabel}
                          </button>
                        )}
                        entries={fontMenuEntries}
                      />
                    </SettingRow>
                    {selectedFontPreset === "custom" && (
                      <SettingRow
                        title="Custom font family"
                        htmlFor="custom-font-input"
                        help="A font name or a CSS font stack."
                        error={errorFor("custom-font-input")}
                        stacked
                      >
                        <input
                          id="custom-font-input"
                          type="text"
                          className="text-input modal-input"
                          value={formData.fontFamily}
                          onChange={(e) => update({ fontFamily: e.target.value })}
                          placeholder="e.g. Hack, 'Comic Mono', monospace"
                          aria-invalid={Boolean(errorFor("custom-font-input")) || undefined}
                        />
                      </SettingRow>
                    )}
                    <div
                      className="font-preview-box"
                      aria-label="Font preview"
                      style={{
                        fontFamily: formData.fontFamily,
                        fontSize: `${formData.fontSize}px`,
                        lineHeight: formData.lineHeight,
                      }}
                    >
                      The quick brown fox jumps over the lazy dog.
                      <br />
                      0123456789 0O 1lI {"{}"} &lt;= =&gt; === !== &amp;&amp; || -&gt;
                    </div>
                  </div>
                )}

                {groupTitle("terminal", "Metrics")}
                {groupOn("terminal", "Metrics") && (
                  <div className="settings-group">
                    {on("fontSize") && (
                      <SettingRow
                        title="Font size"
                        htmlFor="font-size-input"
                        help="In px. Ctrl + / Ctrl − in a terminal zoom it too."
                        error={errorFor("font-size-input")}
                      >
                        <div className="settings-number">
                          <input
                            id="font-size-input"
                            type="number"
                            className="text-input modal-input"
                            min={8}
                            max={36}
                            value={Number.isFinite(formData.fontSize) ? formData.fontSize : ""}
                            onChange={(e) => update({ fontSize: e.target.valueAsNumber })}
                            aria-invalid={Boolean(errorFor("font-size-input")) || undefined}
                          />
                          <span className="settings-unit">px</span>
                        </div>
                      </SettingRow>
                    )}
                    {on("lineHeight") && (
                      <SettingRow
                        title="Line height"
                        htmlFor="line-height-input"
                        help={`${TERMINAL_LAYOUT_LIMITS.lineHeight.min} to ${TERMINAL_LAYOUT_LIMITS.lineHeight.max}.`}
                        error={errorFor("line-height-input")}
                      >
                        <div className="settings-number">
                          <input
                            id="line-height-input"
                            type="number"
                            className="text-input modal-input"
                            min={TERMINAL_LAYOUT_LIMITS.lineHeight.min}
                            max={TERMINAL_LAYOUT_LIMITS.lineHeight.max}
                            step={0.05}
                            value={
                              Number.isFinite(
                                formData.lineHeight ?? TERMINAL_LAYOUT_DEFAULTS.lineHeight
                              )
                                ? (formData.lineHeight ?? TERMINAL_LAYOUT_DEFAULTS.lineHeight)
                                : ""
                            }
                            onChange={(e) => update({ lineHeight: e.target.valueAsNumber })}
                            aria-invalid={Boolean(errorFor("line-height-input")) || undefined}
                          />
                        </div>
                      </SettingRow>
                    )}
                    {on("padding") && (
                      <SettingRow
                        title="Padding"
                        help="Horizontal × vertical, in px."
                        error={errorFor("padding-x-input") ?? errorFor("padding-y-input")}
                      >
                        <div className="settings-pair">
                          <input
                            id="padding-x-input"
                            type="number"
                            className="text-input modal-input"
                            aria-label="Horizontal padding (px)"
                            min={TERMINAL_LAYOUT_LIMITS.padding.min}
                            max={TERMINAL_LAYOUT_LIMITS.padding.max}
                            value={
                              Number.isFinite(
                                formData.terminalPaddingX ?? TERMINAL_LAYOUT_DEFAULTS.paddingX
                              )
                                ? (formData.terminalPaddingX ?? TERMINAL_LAYOUT_DEFAULTS.paddingX)
                                : ""
                            }
                            onChange={(e) => update({ terminalPaddingX: e.target.valueAsNumber })}
                            aria-invalid={Boolean(errorFor("padding-x-input")) || undefined}
                          />
                          <span className="settings-unit" aria-hidden="true">
                            ×
                          </span>
                          <input
                            id="padding-y-input"
                            type="number"
                            className="text-input modal-input"
                            aria-label="Vertical padding (px)"
                            min={TERMINAL_LAYOUT_LIMITS.padding.min}
                            max={TERMINAL_LAYOUT_LIMITS.padding.max}
                            value={
                              Number.isFinite(
                                formData.terminalPaddingY ?? TERMINAL_LAYOUT_DEFAULTS.paddingY
                              )
                                ? (formData.terminalPaddingY ?? TERMINAL_LAYOUT_DEFAULTS.paddingY)
                                : ""
                            }
                            onChange={(e) => update({ terminalPaddingY: e.target.valueAsNumber })}
                            aria-invalid={Boolean(errorFor("padding-y-input")) || undefined}
                          />
                        </div>
                      </SettingRow>
                    )}
                    {on("scrollback") && (
                      <SettingRow
                        title="Scrollback"
                        htmlFor="scrollback-input"
                        helpId="scrollback-memory-note"
                        help="Lines kept per tab (1,000–100,000). About 1.2 MB of memory per 1,000 lines."
                        error={errorFor("scrollback-input")}
                      >
                        <input
                          id="scrollback-input"
                          type="number"
                          className="text-input modal-input"
                          min={1000}
                          max={100000}
                          step={1000}
                          value={Number.isFinite(formData.scrollback) ? formData.scrollback : ""}
                          onChange={(e) => update({ scrollback: e.target.valueAsNumber })}
                          aria-describedby="scrollback-memory-note"
                          aria-invalid={Boolean(errorFor("scrollback-input")) || undefined}
                        />
                      </SettingRow>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 3. SHELL & TOOLS */}
            {sectionOn("shell") && (
              <section className="settings-tab-panel" aria-label="Shell & tools">
                {sectionHeading("shell")}
                {groupTitle("shell", "Shell")}
                {groupOn("shell", "Shell") && (
                  <div className="settings-group">
                    {on("defaultShell") && (
                      <SettingRow
                        title="Default shell profile"
                        htmlFor="default-shell-select"
                        help="Used for new tabs. Pick another from the + menu."
                      >
                        <select
                          id="default-shell-select"
                          className="select-input modal-input"
                          value={formData.defaultShellId || ""}
                          onChange={(e) => update({ defaultShellId: e.target.value || undefined })}
                        >
                          <option value="">System Default</option>
                          {shells.map((shell) => (
                            <option key={shell.id} value={shell.id}>
                              {shell.name} {shell.is_wsl ? "(WSL)" : ""}
                            </option>
                          ))}
                        </select>
                      </SettingRow>
                    )}
                    {on("customShell") && (
                      <SettingRow
                        title="Custom executable path"
                        htmlFor="custom-shell-input"
                        help="Optional. Overrides the profile above; a missing file shows a launch error."
                      >
                        <input
                          id="custom-shell-input"
                          type="text"
                          className="text-input modal-input mono-input"
                          value={formData.customShellPath || ""}
                          onChange={(e) => update({ customShellPath: e.target.value })}
                          placeholder="e.g. /bin/bash or /bin/zsh"
                          spellCheck={false}
                        />
                      </SettingRow>
                    )}
                    {on("skipProfile") && (
                      <SettingRow
                        title="Skip shell profile scripts"
                        helpId="skip-profile-help"
                        help="Faster launch: PowerShell starts with -NoProfile, so prompt themes and aliases from $PROFILE don't load. Other shells are unaffected. Applies to new tabs."
                      >
                        <Switch
                          label="Skip shell profile scripts"
                          describedBy="skip-profile-help"
                          checked={Boolean(formData.skipShellProfile)}
                          onChange={(v) => update({ skipShellProfile: v })}
                        />
                      </SettingRow>
                    )}
                  </div>
                )}

                {groupTitle("shell", "Code editor")}
                {on("editor") && (
                  <div className="settings-group">
                    <SettingRow
                      title="Default code editor"
                      htmlFor="editor-preset-select"
                      help="Opened by the Editor button and “Open project in code editor”."
                    >
                      <select
                        id="editor-preset-select"
                        className="select-input modal-input"
                        value={selectedEditorPreset}
                        onChange={(e) => handleEditorPresetChange(e.target.value)}
                      >
                        {EDITOR_PRESETS.map((editor) => (
                          <option key={editor.value} value={editor.value}>
                            {editor.label}
                          </option>
                        ))}
                      </select>
                    </SettingRow>
                    {selectedEditorPreset === "custom" && (
                      <SettingRow
                        title="Custom editor command"
                        htmlFor="editor-path-input"
                        help="An executable name or path; run without a shell."
                      >
                        <input
                          id="editor-path-input"
                          type="text"
                          className="text-input modal-input mono-input"
                          value={formData.editorPath || ""}
                          onChange={(e) => update({ editorPath: e.target.value })}
                          placeholder="e.g. code, cursor, /usr/bin/vscodium, hx"
                          spellCheck={false}
                        />
                      </SettingRow>
                    )}
                  </div>
                )}

                {groupTitle("shell", "Startup")}
                {groupOn("shell", "Startup") && (
                  <div className="settings-group">
                    {on("startup") && (
                      <SettingRow
                        title="Open Kai Terminal at sign-in"
                        helpId="startup-help"
                        help="Registers Kai to start when you sign in to this computer."
                      >
                        <Switch
                          label="Open Kai Terminal at sign-in"
                          describedBy="startup-help"
                          checked={Boolean(formData.launchAtStartup)}
                          onChange={(v) => update({ launchAtStartup: v })}
                        />
                      </SettingRow>
                    )}
                    {on("restore") && (
                      <SettingRow
                        title="Restore previous session automatically"
                        helpId="restore-help"
                        help="Off: Kai opens one fresh tab and offers “Load session” instead."
                      >
                        <Switch
                          label="Restore previous session automatically"
                          describedBy="restore-help"
                          checked={Boolean(formData.autoRestoreSession)}
                          onChange={(v) => update({ autoRestoreSession: v })}
                        />
                      </SettingRow>
                    )}
                  </div>
                )}
              </section>
            )}

            {/* 4. SHORTCUTS: while searching settings, a pointer into the full list. */}
            {searching && sectionOn("shortcuts") && (
              <section className="settings-tab-panel" aria-label="Shortcuts">
                {sectionHeading("shortcuts")}
                <div className="settings-group">
                  <SettingRow
                    title="Keyboard shortcuts"
                    help={
                      shortcutHitCount > 0
                        ? `${shortcutHitCount} ${shortcutHitCount === 1 ? "shortcut matches" : "shortcuts match"} “${settingsQuery.trim()}”.`
                        : "Change the keys for tabs, panes, the app and music."
                    }
                  >
                    <button
                      type="button"
                      className="btn btn-secondary btn-small"
                      onClick={() => {
                        setShortcutFilter(shortcutHitCount > 0 ? settingsQuery.trim() : "");
                        goTo("shortcuts");
                      }}
                    >
                      Show shortcuts
                    </button>
                  </SettingRow>
                </div>
              </section>
            )}

            {!searching && activeTab === "shortcuts" && (
              <section className="settings-tab-panel" aria-label="Shortcuts">
                <div className="settings-shortcuts-head">
                  <div className="settings-search settings-search-wide">
                    <Search size={14} className="settings-search-icon" aria-hidden="true" />
                    <input
                      type="search"
                      className="text-input modal-input shortcut-filter"
                      value={shortcutFilter}
                      onChange={(e) => setShortcutFilter(e.target.value)}
                      placeholder="Find a shortcut, e.g. music, split, Ctrl+T"
                      aria-label="Find a shortcut"
                    />
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={handleResetBindings}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>Reset shortcuts</span>
                  </button>
                </div>
                <p className="settings-help-line">
                  Click a shortcut and press the new keys. Esc cancels, Backspace clears. Use{" "}
                  {isMac ? "Cmd" : "Ctrl"} or {isMac ? "Option" : "Alt"} with a key, or F1–F12 on
                  its own.
                </p>
                {shortcutFiltering && visibleGroups.length === 0 && visibleHelp.length === 0 && (
                  <p className="settings-empty" role="status">
                    No shortcut matches “{shortcutFilter.trim()}”.
                  </p>
                )}

                {(conflicts.length > 0 || reservedConflicts.length > 0) && (
                  <p className="error-text" role="alert">
                    Conflicting shortcuts must be resolved before saving.
                  </p>
                )}

                {visibleGroups.map(({ heading, actions }) => (
                  <div key={heading}>
                    <div className="settings-group-title">{heading}</div>
                    <div className="settings-group shortcuts-table">
                      {actions.map((action) => {
                        const isRecording = recordingAction === action;
                        const placeholder = platformLabel(defaultFor(action), isMac);
                        return (
                          <div key={action} className="shortcut-row-item">
                            <span className="shortcut-label">{BINDING_LABELS[action]}</span>
                            <div className="shortcut-input-group">
                              <input
                                type="text"
                                className={`text-input modal-input shortcut-input ${
                                  isRecording ? "recording" : ""
                                }`}
                                value={
                                  isRecording
                                    ? "Press shortcut..."
                                    : platformLabel(bindingFor(action) || "", isMac)
                                }
                                // A recorder, not a text box: typing here used to write
                                // "Press shortcut...x" into the binding.
                                readOnly
                                {...{ [ESCAPE_OWNER_ATTR]: isRecording ? "true" : undefined }}
                                onKeyDown={(e) => handleShortcutKeyDown(action, e)}
                                onFocus={() => setRecordingAction(action)}
                                onBlur={() => {
                                  if (recordingAction === action) setRecordingAction(null);
                                }}
                                placeholder={placeholder}
                                aria-label={`${BINDING_LABELS[action]} shortcut`}
                              />
                              {(bindingErrors[action] ||
                                conflictedActions.has(action) ||
                                reservedFor.has(action)) && (
                                <p className="error-text" role="alert">
                                  {bindingErrors[action] ??
                                    (reservedFor.has(action)
                                      ? `${platformLabel(bindingFor(action), isMac)} is reserved for "${reservedFor.get(action)}".`
                                      : `${platformLabel(
                                          bindingFor(action),
                                          isMac
                                        )} is also used by ${conflictPartners(action)}. Change one of them.`)}
                                </p>
                              )}
                            </div>
                            <button
                              type="button"
                              className="btn btn-ghost btn-small shortcut-reset"
                              onClick={() => handleResetOne(action)}
                              // Always in the layout so rows stay aligned; only usable
                              // (and visible) once the shortcut differs from its default.
                              style={{ visibility: isCustomised(action) ? "visible" : "hidden" }}
                              disabled={!isCustomised(action)}
                              tabIndex={isCustomised(action) ? 0 : -1}
                              aria-label={`Reset ${BINDING_LABELS[action]} to ${platformLabel(
                                defaultFor(action),
                                isMac
                              )}`}
                              title={`Reset to ${platformLabel(defaultFor(action), isMac)}`}
                            >
                              <RotateCcw size={12} aria-hidden="true" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {visibleHelp.length > 0 && (
                  <div>
                    <div className="settings-group-title">
                      Other built-in shortcuts <Badge>fixed</Badge>
                    </div>
                    <div className="settings-group shortcuts-table">
                      {visibleHelp.map((row) => (
                        <div key={row.keys} className="shortcut-row-item">
                          <span className="shortcut-label">{row.label}</span>
                          <kbd>{isMac ? row.keys.replace(/Ctrl/g, "Cmd") : row.keys}</kbd>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </section>
            )}

            {/* 5. UPDATES & ABOUT */}
            {sectionOn("updates") && (
              <section className="settings-tab-panel" aria-label="Updates & about">
                {sectionHeading("updates")}
                {on("about") && (
                  <div className="settings-about">
                    <div className="settings-about-text">
                      <strong>Kai Terminal {appVersion}</strong>
                      <span>
                        {updateInfo?.publishedAt && !updateInfo.error
                          ? `Published ${new Date(updateInfo.publishedAt).toLocaleDateString(
                              undefined,
                              { year: "numeric", month: "short", day: "numeric" }
                            )} · `
                          : ""}
                        by {updateInfo?.releaseAuthor || "surajthaqurie"}
                      </span>
                    </div>
                    {updateInfo?.updateAvailable && updateInfo.latestVersion ? (
                      <span role="status">
                        <Badge tone="info">Update available: v{updateInfo.latestVersion}</Badge>
                      </span>
                    ) : updateInfo && !updateInfo.error && updateInfo.latestVersion ? (
                      <span role="status">
                        <Badge tone="success">Up to date</Badge>
                      </span>
                    ) : updateInfo?.error ? (
                      <span role="status">
                        <Badge tone="danger">Check failed</Badge>
                      </span>
                    ) : (
                      <Badge>Not checked yet</Badge>
                    )}
                  </div>
                )}

                {groupTitle("updates", "Updates")}
                {groupOn("updates", "Updates") && (
                  <div className="settings-group">
                    {on("autoUpdate") && (
                      <SettingRow
                        title="Check for updates automatically"
                        helpId="auto-update-help"
                        help="Once a day at startup and every few hours while Kai is open."
                      >
                        <Switch
                          label="Check for updates automatically"
                          describedBy="auto-update-help"
                          checked={formData.autoCheckUpdates ?? true}
                          onChange={(v) => update({ autoCheckUpdates: v })}
                        />
                      </SettingRow>
                    )}
                    {on("checkNow") && (
                      <SettingRow
                        title="Check now"
                        help={
                          updateInfo?.error
                            ? `Last check failed: ${updateInfo.error}`
                            : "Looks for a newer release on GitHub. When an installer fits this PC, Kai downloads it, installs it and restarts."
                        }
                        stacked
                      >
                        <div className="settings-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-small"
                            onClick={onCheckUpdates}
                            disabled={isCheckingUpdates || !onCheckUpdates}
                          >
                            <RefreshCw
                              size={13}
                              className={isCheckingUpdates ? "spin" : ""}
                              aria-hidden="true"
                            />
                            <span>{isCheckingUpdates ? "Checking…" : "Check for updates"}</span>
                          </button>
                          {updateInfo?.updateAvailable &&
                            updateInfo.latestVersion &&
                            updateInfo.selectedAsset &&
                            onDownloadAndInstall && (
                              <button
                                type="button"
                                className="btn btn-primary btn-small"
                                onClick={onDownloadAndInstall}
                                disabled={
                                  updateDownload?.status === "downloading" ||
                                  updateDownload?.status === "installing"
                                }
                                title={`Download ${updateInfo.selectedAssetLabel ?? "installer"} and install automatically`}
                              >
                                <Download size={14} aria-hidden="true" />
                                <span>
                                  {updateDownload?.status === "downloading"
                                    ? `Downloading${updateDownload.progress != null ? ` ${Math.round(updateDownload.progress)}%` : "…"}`
                                    : updateDownload?.status === "installing"
                                      ? "Installing…"
                                      : updateDownload?.status === "ready"
                                        ? `Install v${updateInfo.latestVersion} now`
                                        : `Download & install v${updateInfo.latestVersion}`}
                                </span>
                              </button>
                            )}
                          {updateInfo?.updateAvailable &&
                            updateInfo.latestVersion &&
                            onViewUpdate && (
                              <button
                                type="button"
                                className="btn btn-secondary btn-small"
                                onClick={onViewUpdate}
                                title={
                                  updateInfo.selectedAsset
                                    ? "Open the release page instead of auto-install"
                                    : "Open the release page to download manually"
                                }
                              >
                                <ExternalLink size={14} aria-hidden="true" />
                                <span>
                                  {updateInfo.selectedAsset
                                    ? "Release notes"
                                    : `Update to v${updateInfo.latestVersion}`}
                                </span>
                              </button>
                            )}
                        </div>
                        {updateDownload?.status === "ready" && (
                          <p className="muted-text" role="status">
                            {describeUpdateStep(updateDownload)}
                          </p>
                        )}
                        {updateDownload &&
                          (updateDownload.status === "downloading" ||
                            updateDownload.status === "installing") && (
                            <div className="update-progress-row" role="status">
                              <UpdateProgressBar state={updateDownload} />
                              <span className="muted-text">
                                {describeUpdateStep(updateDownload)}
                              </span>
                            </div>
                          )}
                        {updateInfo?.selectedAsset && updateDownload?.status !== "installing" && (
                          <p className="muted-text" role="status">
                            Installer for this device: {updateInfo.selectedAsset.name}
                            {updateInfo.selectedAssetLabel
                              ? ` (${updateInfo.selectedAssetLabel})`
                              : ""}
                            .
                          </p>
                        )}
                        {updateDownload?.status === "error" && updateDownload.message && (
                          <p className="error-text" role="alert">
                            {updateDownload.message}
                          </p>
                        )}
                        {updateDownload?.status === "installed" && updateDownload.message && (
                          <p className="muted-text" role="status">
                            {updateDownload.message}
                          </p>
                        )}
                      </SettingRow>
                    )}
                  </div>
                )}
              </section>
            )}
          </div>
        </div>

        <div className="modal-footer settings-footer">
          {confirmReset ? (
            <div
              className="settings-reset-confirm"
              role="alertdialog"
              aria-label="Reset all settings"
            >
              <span>Reset every setting to its default? Nothing changes until you save.</span>
              <button
                type="button"
                className="btn btn-secondary btn-small"
                autoFocus
                onClick={() => setConfirmReset(false)}
              >
                Cancel
              </button>
              <button type="button" className="btn btn-danger btn-small" onClick={handleReset}>
                Reset to defaults
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConfirmReset(true)}
                title="Asks for confirmation first"
              >
                <RotateCcw size={14} aria-hidden="true" />
                <span>Reset all to defaults…</span>
              </button>
              <div className="footer-actions">
                <span className="settings-status" aria-live="polite">
                  {footerStatus()}
                </span>
                {dirty ? (
                  <button type="button" className="btn" onClick={handleDiscard}>
                    Discard
                  </button>
                ) : (
                  <button type="button" className="btn" onClick={handleCancel}>
                    Close
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={handleSave}
                  disabled={!canSave}
                  title={
                    errorCount > 0
                      ? "Fix the errors first"
                      : dirty
                        ? `Save settings (${isMac ? "Cmd" : "Ctrl"}+S)`
                        : "Nothing to save"
                  }
                >
                  <Save size={14} aria-hidden="true" />
                  <span>Save settings</span>
                  <Kbd>{isMac ? "⌘S" : "Ctrl S"}</Kbd>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
