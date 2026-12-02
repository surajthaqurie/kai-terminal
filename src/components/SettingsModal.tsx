import { windowTransparencySupported } from "../services/windowOpacity";
import { FC, useState, useEffect } from "react";
import { ESCAPE_OWNER_ATTR, useModalBehavior } from "../hooks/useModalBehavior";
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
import { Badge } from "./ui";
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
  X,
  Save,
  RotateCcw,
  Palette,
  Type,
  Terminal,
  Keyboard,
  ArrowUpCircle,
  Download,
  ExternalLink,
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
  const [formData, setFormData] = useState<UserSettings>(settings);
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
  const isMac = isMacPlatform();

  useEffect(() => {
    setFormData(settings);
    setBindingErrors({});
    const currentEditor = (settings.editorPath || "").trim();
    const matchedEditor = EDITOR_PRESETS.find((e) => e.value === currentEditor);
    setSelectedEditorPreset(matchedEditor ? matchedEditor.value : currentEditor ? "custom" : "");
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
      heading: "Music Time",
      actions: [
        "toggleMusic",
        "musicPlayPause",
        "musicPrevious",
        "musicNext",
        "musicMute",
      ] satisfies ShortcutActionId[],
    },
    {
      heading: "Terminal keys (zoom, copy / paste, scroll, tab jump)",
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
  const filterWords = splitWords(shortcutFilter);
  const filterIsChord = shortcutFilter.includes("+");
  const rowMatches = (label: string, keys: string, group: string) => {
    if (filterWords.length === 0) return true;
    if (filterIsChord) {
      const keyWords = splitWords(keys);
      return filterWords.every((w) => keyWords.includes(w));
    }
    const words = splitWords(`${label} ${keys} ${group}`);
    return filterWords.every((w) => words.some((t) => t.startsWith(w)));
  };
  const visibleGroups = bindingGroups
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
  const visibleHelp = FIXED_SHORTCUT_HELP.filter((row) =>
    rowMatches(row.label, isMac ? row.keys.replace(/Ctrl/g, "Cmd") : row.keys, "other built-in")
  );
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

  const handleBindingChange = (action: AnyShortcutId, value: string) => {
    let err: string | null;
    if (isFixedAction(action)) {
      setFormData({
        ...formData,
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
      setFormData({ ...formData, keybindings: next });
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
    setFormData({
      ...formData,
      keybindings: { ...DEFAULT_SETTINGS.keybindings },
      fixedKeybindings: { ...DEFAULT_FIXED_SHORTCUTS },
    });
    setBindingErrors({});
    setRecordingAction(null);
  };

  const handleFontPresetChange = (val: string) => {
    setSelectedFontPreset(val);
    if (val !== "custom") {
      setFormData((prev) => ({ ...prev, fontFamily: val }));
    }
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
    if (val !== "custom") {
      setFormData((prev) => ({ ...prev, editorPath: val }));
    }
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

  const hasBindingErrors =
    Object.keys(bindingErrors).length > 0 || conflicts.length > 0 || reservedConflicts.length > 0;

  const handleSave = () => {
    if (hasBindingErrors) return;
    const normalized = SettingsService.normalize(formData);
    SettingsService.saveSettings(normalized);
    onSaveSettings(normalized);
    onClose();
  };

  const handleReset = () => {
    setFormData(DEFAULT_SETTINGS);
    setBindingErrors({});
    applyThemeToDocument(DEFAULT_SETTINGS.theme);
    const matchedFont = FONT_PRESETS.find((p) => p.value === DEFAULT_SETTINGS.fontFamily);
    setSelectedFontPreset(matchedFont ? matchedFont.value : "custom");
    setSelectedEditorPreset("");
    setRecordingAction(null);
  };

  const currentOpacityPercent = Math.round((formData.opacity ?? 1.0) * 100);

  return (
    <div className="modal-backdrop" onClick={handleCancel}>
      <div
        className="settings-modal settings-tabs-modal"
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h3>Settings</h3>
          <button className="btn-close" onClick={handleCancel} title="Close">
            <X size={18} />
          </button>
        </div>

        {/* Tab Navigation Header */}
        <div className="modal-tabs" role="tablist">
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === "appearance" ? "active" : ""}`}
            onClick={() => setActiveTab("appearance")}
            role="tab"
            aria-selected={activeTab === "appearance"}
          >
            <Palette size={16} />
            <span>Appearance</span>
          </button>
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === "terminal" ? "active" : ""}`}
            onClick={() => setActiveTab("terminal")}
            role="tab"
            aria-selected={activeTab === "terminal"}
          >
            <Type size={16} />
            <span>Font & Display</span>
          </button>
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === "shell" ? "active" : ""}`}
            onClick={() => setActiveTab("shell")}
            role="tab"
            aria-selected={activeTab === "shell"}
          >
            <Terminal size={16} />
            <span>Shell & Tools</span>
          </button>
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === "shortcuts" ? "active" : ""}`}
            onClick={() => setActiveTab("shortcuts")}
            role="tab"
            aria-selected={activeTab === "shortcuts"}
          >
            <Keyboard size={16} />
            <span>Shortcuts</span>
          </button>
          <button
            type="button"
            className={`modal-tab-btn ${activeTab === "updates" ? "active" : ""}`}
            onClick={() => setActiveTab("updates")}
            role="tab"
            aria-selected={activeTab === "updates"}
          >
            <ArrowUpCircle size={16} />
            <span>Updates</span>
            {updateInfo?.updateAvailable && (
              <span className="toolbar-update-dot" aria-hidden="true" />
            )}
          </button>
        </div>

        <div className="modal-body">
          {/* 1. APPEARANCE TAB */}
          {activeTab === "appearance" && (
            <div className="settings-tab-panel">
              <div className="setting-field">
                <label>Color Theme</label>
                <div className="theme-selector-grid">
                  {THEME_OPTIONS.map((theme) => {
                    const isSelected = formData.theme === theme.id;
                    return (
                      <button
                        key={theme.id}
                        type="button"
                        className={`theme-card ${isSelected ? "selected" : ""}`}
                        onClick={() => setFormData({ ...formData, theme: theme.id })}
                      >
                        <div className="theme-card-preview" style={{ backgroundColor: theme.bg }}>
                          <span className="preview-dot" style={{ backgroundColor: theme.accent }} />
                          <span className="preview-text" style={{ color: theme.fg }}>
                            &gt;_
                          </span>
                        </div>
                        <span className="theme-card-name">
                          {theme.name}
                          {theme.colorScheme === "light" && <Badge>Light</Badge>}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="setting-field">
                <div className="label-with-value">
                  <label htmlFor="terminal-opacity-slider">Terminal Background Opacity</label>
                  <span className="slider-badge">{currentOpacityPercent}%</span>
                </div>
                <div className="slider-container">
                  <input
                    id="terminal-opacity-slider"
                    type="range"
                    className="slider-input"
                    min={20}
                    max={100}
                    step={1}
                    value={currentOpacityPercent}
                    onChange={(e) => {
                      const val = parseInt(e.target.value) / 100;
                      setFormData({ ...formData, opacity: val });
                    }}
                  />
                </div>
                <p className="muted-text">
                  Fades the terminal background and the window chrome so the desktop shows through.
                  {!windowTransparencySupported() &&
                    " On macOS (and in a browser) only the terminal background fades."}
                </p>
              </div>

              <div className="setting-row">
                <div className="setting-field">
                  <label htmlFor="cursor-style-select">Cursor Style</label>
                  <select
                    id="cursor-style-select"
                    className="select-input modal-input"
                    value={formData.cursorStyle || "block"}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        cursorStyle: e.target.value as CursorStyle,
                      })
                    }
                  >
                    <option value="block">Block</option>
                    <option value="underline">Underline</option>
                    <option value="bar">Bar (Vertical Line)</option>
                  </select>
                </div>

                <div className="setting-field checkbox-field align-end">
                  <label className="checkbox-label">
                    <input
                      type="checkbox"
                      checked={formData.cursorBlink}
                      onChange={(e) => setFormData({ ...formData, cursorBlink: e.target.checked })}
                    />
                    <span>Cursor Blink</span>
                  </label>
                </div>
              </div>

              <div className="setting-field checkbox-field">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={Boolean(formData.showMusicPlayer)}
                    onChange={(e) =>
                      setFormData({ ...formData, showMusicPlayer: e.target.checked })
                    }
                  />
                  <span>YouTube music player</span>
                </label>
              </div>
            </div>
          )}

          {/* 2. FONT & DISPLAY TAB */}
          {activeTab === "terminal" && (
            <div className="settings-tab-panel">
              <div className="setting-field">
                <label htmlFor="font-preset-select">Font Family (System & Monospace)</label>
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
              </div>

              {selectedFontPreset === "custom" && (
                <div className="setting-field">
                  <label htmlFor="custom-font-input">Custom Font Family</label>
                  <input
                    id="custom-font-input"
                    type="text"
                    className="text-input modal-input"
                    value={formData.fontFamily}
                    onChange={(e) => setFormData({ ...formData, fontFamily: e.target.value })}
                    placeholder="e.g. Hack, 'Comic Mono', monospace"
                  />
                </div>
              )}

              <div className="setting-field">
                <label>Font Preview</label>
                <div
                  className="font-preview-box"
                  style={{
                    fontFamily: formData.fontFamily,
                    fontSize: `${formData.fontSize}px`,
                    lineHeight: formData.lineHeight,
                  }}
                >
                  The quick brown fox jumps over the lazy dog.
                  <br />
                  0123456789 &lt;= =&gt; === !== &amp;&amp; || -&gt;
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-field">
                  <label htmlFor="font-size-input">Font Size (px)</label>
                  <input
                    id="font-size-input"
                    type="number"
                    className="text-input modal-input"
                    min={8}
                    max={36}
                    value={formData.fontSize}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        fontSize: Math.max(8, Math.min(36, parseInt(e.target.value) || 12)),
                      })
                    }
                  />
                </div>

                <div className="setting-field">
                  <label htmlFor="scrollback-input">Scrollback Buffer (lines)</label>
                  <input
                    id="scrollback-input"
                    type="number"
                    className="text-input modal-input"
                    min={1000}
                    max={100000}
                    step={1000}
                    value={formData.scrollback}
                    onChange={(e) =>
                      setFormData({
                        ...formData,
                        scrollback: Math.max(1000, parseInt(e.target.value) || 10000),
                      })
                    }
                    aria-describedby="scrollback-memory-note"
                  />
                  <p id="scrollback-memory-note" className="muted-text">
                    Kept in memory for every open tab: roughly 1.2 MB per 1,000 lines at 100
                    columns, so 100,000 lines is about 120 MB per tab.
                  </p>
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-field">
                  <label htmlFor="line-height-input">Line Height</label>
                  <input
                    id="line-height-input"
                    type="number"
                    className="text-input modal-input"
                    min={TERMINAL_LAYOUT_LIMITS.lineHeight.min}
                    max={TERMINAL_LAYOUT_LIMITS.lineHeight.max}
                    step={0.05}
                    value={formData.lineHeight ?? TERMINAL_LAYOUT_DEFAULTS.lineHeight}
                    onChange={(e) =>
                      setFormData({ ...formData, lineHeight: e.target.valueAsNumber })
                    }
                  />
                </div>

                <div className="setting-field">
                  <label htmlFor="padding-x-input">Horizontal Padding (px)</label>
                  <input
                    id="padding-x-input"
                    type="number"
                    className="text-input modal-input"
                    min={TERMINAL_LAYOUT_LIMITS.padding.min}
                    max={TERMINAL_LAYOUT_LIMITS.padding.max}
                    value={formData.terminalPaddingX ?? TERMINAL_LAYOUT_DEFAULTS.paddingX}
                    onChange={(e) =>
                      setFormData({ ...formData, terminalPaddingX: e.target.valueAsNumber })
                    }
                  />
                </div>

                <div className="setting-field">
                  <label htmlFor="padding-y-input">Vertical Padding (px)</label>
                  <input
                    id="padding-y-input"
                    type="number"
                    className="text-input modal-input"
                    min={TERMINAL_LAYOUT_LIMITS.padding.min}
                    max={TERMINAL_LAYOUT_LIMITS.padding.max}
                    value={formData.terminalPaddingY ?? TERMINAL_LAYOUT_DEFAULTS.paddingY}
                    onChange={(e) =>
                      setFormData({ ...formData, terminalPaddingY: e.target.valueAsNumber })
                    }
                  />
                </div>
              </div>
            </div>
          )}

          {/* 3. SHELL & TOOLS TAB */}
          {activeTab === "shell" && (
            <div className="settings-tab-panel">
              <div className="setting-field">
                <label htmlFor="default-shell-select">Default Shell Profile</label>
                <select
                  id="default-shell-select"
                  className="select-input modal-input"
                  value={formData.defaultShellId || ""}
                  onChange={(e) =>
                    setFormData({
                      ...formData,
                      defaultShellId: e.target.value || undefined,
                    })
                  }
                >
                  <option value="">System Default</option>
                  {shells.map((shell) => (
                    <option key={shell.id} value={shell.id}>
                      {shell.name} {shell.is_wsl ? "(WSL)" : ""}
                    </option>
                  ))}
                </select>
                <p className="muted-text">
                  Choose the default shell profile activated when opening new sessions or tabs.
                </p>
              </div>

              <div className="setting-field">
                <label htmlFor="custom-shell-input">Custom Shell Executable Path (optional)</label>
                <input
                  id="custom-shell-input"
                  type="text"
                  className="text-input modal-input"
                  value={formData.customShellPath || ""}
                  onChange={(e) => setFormData({ ...formData, customShellPath: e.target.value })}
                  placeholder="e.g. /bin/bash or /bin/zsh"
                />
                <p className="muted-text">
                  Overrides the profile above when set. Validated locally; missing binaries show a
                  launch error instead of failing silently.
                </p>
              </div>

              <div className="setting-field">
                <label htmlFor="editor-preset-select">Default Code Editor</label>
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
                <p className="muted-text">
                  Configures which code editor opens when clicking the Editor icon or triggering the
                  shortcut.
                </p>
              </div>

              {selectedEditorPreset === "custom" && (
                <div className="setting-field">
                  <label htmlFor="editor-path-input">Custom Code Editor Executable Path</label>
                  <input
                    id="editor-path-input"
                    type="text"
                    className="text-input modal-input"
                    value={formData.editorPath || ""}
                    onChange={(e) => setFormData({ ...formData, editorPath: e.target.value })}
                    placeholder="e.g. code, cursor, /usr/bin/vscodium, hx"
                  />
                  <p className="muted-text">
                    Executable used to open project directories. Validated safely without shell
                    string interpolation.
                  </p>
                </div>
              )}

              <div className="setting-field checkbox-field">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={Boolean(formData.skipShellProfile)}
                    onChange={(e) =>
                      setFormData({ ...formData, skipShellProfile: e.target.checked })
                    }
                  />
                  <span>Skip shell profile scripts (faster launch)</span>
                </label>
                <p className="muted-text">
                  Adds -NoProfile for PowerShell/pwsh so new tabs skip $PROFILE scripts (prompt
                  themes, conda init). Prompt customizations and aliases stop loading while on.
                  Other shells are unaffected. Applies to new sessions.
                </p>
              </div>

              <div className="setting-field checkbox-field">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={Boolean(formData.launchAtStartup)}
                    onChange={(e) =>
                      setFormData({ ...formData, launchAtStartup: e.target.checked })
                    }
                  />
                  <span>Open Kai Terminal at startup</span>
                </label>
                <p className="muted-text">
                  Registers launch-at-login with the OS (Windows sign-in task, Linux XDG Autostart,
                  macOS LaunchAgent). Applies when you save settings.
                </p>
              </div>

              <div className="setting-field checkbox-field">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={Boolean(formData.autoRestoreSession)}
                    onChange={(e) =>
                      setFormData({ ...formData, autoRestoreSession: e.target.checked })
                    }
                  />
                  <span>Restore previous session automatically</span>
                </label>
                <p className="muted-text">
                  Off by default for a fast launch: Kai opens one fresh tab and offers a “Load
                  session” button instead of spawning every previous tab at startup.
                </p>
              </div>
            </div>
          )}

          {/* 4. KEYBOARD SHORTCUTS TAB */}
          {activeTab === "shortcuts" && (
            <div className="settings-tab-panel">
              <div className="setting-field">
                <div className="label-with-value">
                  <label>
                    Keyboard Shortcuts{" "}
                    <span className="muted-text">
                      (Click a field and press the new key combination. Esc cancels. Use{" "}
                      {isMac ? "Cmd" : "Ctrl"} or {isMac ? "Option" : "Alt"} with a key, or F1–F12
                      on its own)
                    </span>
                  </label>
                  <button
                    type="button"
                    className="btn btn-secondary btn-small"
                    onClick={handleResetBindings}
                  >
                    <RotateCcw size={12} />
                    <span>Reset All to Defaults</span>
                  </button>
                </div>

                <input
                  type="search"
                  className="text-input modal-input shortcut-filter"
                  value={shortcutFilter}
                  onChange={(e) => setShortcutFilter(e.target.value)}
                  placeholder="Find a shortcut, e.g. music, split, Ctrl+T"
                  aria-label="Find a shortcut"
                />
                {filterWords.length > 0 &&
                  visibleGroups.length === 0 &&
                  visibleHelp.length === 0 && (
                    <p className="muted-text mt-3" role="status">
                      No shortcut matches “{shortcutFilter.trim()}”.
                    </p>
                  )}

                {visibleGroups.map(({ heading, actions }) => (
                  <div key={heading} className="mt-4">
                    <label className="block-label">{heading}</label>
                    <div className="shortcuts-table">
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
                              className="btn btn-secondary btn-small shortcut-reset"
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
                              <RotateCcw size={12} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))}

                {(conflicts.length > 0 || reservedConflicts.length > 0) && (
                  <p className="error-text mt-2" role="alert">
                    Conflicting shortcuts must be resolved before saving.
                  </p>
                )}

                {visibleHelp.length > 0 && (
                  <label className="block-label mt-4">
                    Other built-in shortcuts{" "}
                    <span className="muted-text">(fixed, not remappable)</span>
                  </label>
                )}
                <div className="shortcuts-table">
                  {visibleHelp.map((row) => (
                    <div key={row.keys} className="shortcut-row-item">
                      <span className="shortcut-label">{row.label}</span>
                      <kbd className="muted-text">
                        {isMac ? row.keys.replace(/Ctrl/g, "Cmd") : row.keys}
                      </kbd>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* 5. UPDATES TAB */}
          {activeTab === "updates" && (
            <div className="settings-tab-panel">
              <div className="setting-field">
                <label>Application Information</label>
                <div className="update-details-list">
                  <div className="update-detail-row">
                    <span className="update-detail-label">• Application:</span>
                    <span className="update-detail-value">
                      v{appVersion}
                      {updateInfo?.latestVersion &&
                        !updateInfo.updateAvailable &&
                        !updateInfo.error && <span className="update-latest-badge"> (latest)</span>}
                    </span>
                  </div>

                  <div className="update-detail-row">
                    <span className="update-detail-label">• Author:</span>
                    <span className="update-detail-value">
                      {updateInfo?.releaseAuthor || "surajthaqurie"}
                    </span>
                  </div>

                  <div className="update-detail-row">
                    <span className="update-detail-label">• Published:</span>
                    <span className="update-detail-value">
                      {updateInfo?.publishedAt && !updateInfo?.error
                        ? new Date(updateInfo.publishedAt).toLocaleDateString(undefined, {
                            year: "numeric",
                            month: "short",
                            day: "numeric",
                          })
                        : "—"}
                    </span>
                  </div>

                  <div className="update-detail-row">
                    <span className="update-detail-label">• Status:</span>
                    <span className="update-detail-value">
                      {updateInfo?.updateAvailable && updateInfo.latestVersion ? (
                        <span className="update-available-text" role="status">
                          Update available: v{appVersion} → v{updateInfo.latestVersion}
                        </span>
                      ) : updateInfo && !updateInfo.error && updateInfo.latestVersion ? (
                        <span className="update-uptodate-text" role="status">
                          You&apos;re up to date — you are running the latest version.
                        </span>
                      ) : updateInfo?.error ? (
                        <span className="update-error-text" role="status">
                          Check failed: {updateInfo.error}
                        </span>
                      ) : (
                        <span className="muted-text">Not checked yet in this session.</span>
                      )}
                    </span>
                  </div>
                </div>
              </div>

              <div className="setting-field">
                <div className="footer-actions justify-start">
                  <button
                    type="button"
                    className="btn btn-primary btn-small"
                    onClick={onCheckUpdates}
                    disabled={isCheckingUpdates || !onCheckUpdates}
                  >
                    <ArrowUpCircle size={14} />
                    <span>{isCheckingUpdates ? "Checking…" : "Check for Updates"}</span>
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
                        <Download size={14} />
                        <span>
                          {updateDownload?.status === "downloading"
                            ? `Downloading${updateDownload.progress != null ? ` ${Math.round(updateDownload.progress)}%` : "…"}`
                            : updateDownload?.status === "installing"
                              ? "Installing…"
                              : `Download & Install v${updateInfo.latestVersion}`}
                        </span>
                      </button>
                    )}
                  {updateInfo?.updateAvailable && updateInfo.latestVersion && onViewUpdate && (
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
                      <ExternalLink size={14} />
                      <span>
                        {updateInfo.selectedAsset
                          ? "Release notes"
                          : `Update to v${updateInfo.latestVersion}`}
                      </span>
                    </button>
                  )}
                </div>
                {updateDownload &&
                  (updateDownload.status === "downloading" ||
                    updateDownload.status === "installing") && (
                    <div className="update-progress-row" role="status">
                      <UpdateProgressBar state={updateDownload} />
                      <span className="muted-text">{describeUpdateStep(updateDownload)}</span>
                    </div>
                  )}
                {updateInfo?.selectedAsset && updateDownload?.status !== "installing" && (
                  <p className="muted-text" role="status">
                    Detected installer for this device: {updateInfo.selectedAsset.name}
                    {updateInfo.selectedAssetLabel ? ` (${updateInfo.selectedAssetLabel})` : ""}.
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
                <p className="muted-text">
                  Checks the public GitHub releases page for a newer version. When an installer is
                  available for your OS, Kai downloads it and installs it in the background, then
                  restarts by itself — otherwise use the release page.
                </p>
              </div>

              <div className="setting-field checkbox-field">
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    checked={formData.autoCheckUpdates ?? true}
                    onChange={(e) =>
                      setFormData({ ...formData, autoCheckUpdates: e.target.checked })
                    }
                  />
                  <span>Automatically check for updates</span>
                </label>
                <p className="muted-text">
                  When enabled, Kai checks once per day on startup and every few hours while open.
                  Applies when you save settings.
                </p>
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button className="btn btn-secondary" onClick={handleReset}>
            <RotateCcw size={14} />
            <span>Reset Defaults</span>
          </button>
          <div className="footer-actions">
            <button className="btn" onClick={handleCancel}>
              Cancel
            </button>
            <button className="btn btn-primary" onClick={handleSave} disabled={hasBindingErrors}>
              <Save size={14} />
              <span>Save Settings</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
