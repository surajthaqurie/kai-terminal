import {
  Activity,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Bot,
  ClipboardPaste,
  Code,
  Columns,
  Copy,
  Edit3,
  Combine,
  FolderOpen,
  GitCompare,
  Keyboard,
  Music,
  PackagePlus,
  Play,
  Plus,
  Rows,
  Search,
  Settings,
  SkipBack,
  SkipForward,
  SquareArrowOutUpRight,
  Trash2,
  VolumeX,
  XCircle,
} from "lucide-react";
import {
  DEFAULT_FIXED_SHORTCUTS,
  NEW_WINDOW_BINDING,
  REVIEW_CHANGES_BINDING,
  platformLabel,
} from "../services/shortcuts";
import type { FixedShortcutsConfig, KeybindingsConfig, SplitDirection } from "../types/terminal";
import type { CommandAction } from "./CommandPalette";

/** Everything the command palette can trigger, supplied by the App shell. */
export interface CommandActionContext {
  keybindings: KeybindingsConfig;
  /** The user's remapped terminal keys (copy, paste, clear...); defaults when omitted. */
  fixedKeybindings?: Partial<FixedShortcutsConfig>;
  isMac: boolean;
  newTab: () => void;
  /** Opens another terminal window. */
  newWindow: () => void;
  /** Moves the active tab, running shells included, into a new window. */
  moveTabToNewWindow: () => void;
  /** Moves every other window's tabs, running shells included, into this window. */
  mergeAllWindows?: () => void;
  cycleTab: (step: 1 | -1) => void;
  focusNextPane: () => void;
  focusPrevPane: () => void;
  openWorkspaces: () => void;
  splitPane: (direction: SplitDirection) => void;
  closeActivePane: () => void;
  toggleMusic: () => void;
  /** Sends a transport event (play / pause, next, previous, mute) to the music player. */
  musicCommand: (eventName: string) => void;
  renameActiveTab: () => void;
  openEditor: () => void;
  showGitStatus: () => void;
  reviewChanges: () => void;
  checkUpdates: () => void;
  closeActiveTab: () => void;
  toggleSearch: () => void;
  copySelection: () => void;
  pasteClipboard: () => void;
  clearTerminal: () => void;
  openAiCli: () => void;
  openDiagnostics: () => void;
  /** Opens the dependency setup (Git, Node.js and npm, AI CLIs). */
  openDependencies: () => void;
  openSettings: () => void;
  /** Opens Settings on the Shortcuts tab. */
  openShortcutSettings: () => void;
}

export function buildCommandActions(ctx: CommandActionContext): CommandAction[] {
  const key = (binding: string) => platformLabel(binding, ctx.isMac);
  const kb = ctx.keybindings;
  // Copy / paste / clear are remappable in Settings, so show the CURRENT chord:
  // hard-coded hints went stale as soon as the user changed them.
  const fixed = { ...DEFAULT_FIXED_SHORTCUTS, ...ctx.fixedKeybindings };
  return [
    {
      id: "new-tab",
      label: "New Terminal Session",
      category: "Terminal",
      shortcut: key(kb.newTab),
      icon: <Plus size={16} />,
      perform: ctx.newTab,
    },
    {
      id: "new-window",
      label: "New Window",
      category: "Terminal",
      shortcut: key(NEW_WINDOW_BINDING),
      icon: <AppWindow size={16} />,
      perform: ctx.newWindow,
    },
    {
      id: "move-tab-to-new-window",
      label: "Move Tab to New Window",
      category: "Terminal",
      icon: <SquareArrowOutUpRight size={16} />,
      perform: ctx.moveTabToNewWindow,
    },
    {
      id: "merge-all-windows",
      label: "Merge All Windows into This One",
      category: "Terminal",
      icon: <Combine size={16} />,
      perform: () => ctx.mergeAllWindows?.(),
    },
    {
      id: "next-tab",
      label: "Next Terminal Tab",
      category: "Navigation",
      shortcut: key(kb.nextTab),
      icon: <ArrowRight size={16} />,
      perform: () => ctx.cycleTab(1),
    },
    {
      id: "prev-tab",
      label: "Previous Terminal Tab",
      category: "Navigation",
      shortcut: key(kb.prevTab),
      icon: <ArrowLeft size={16} />,
      perform: () => ctx.cycleTab(-1),
    },
    {
      id: "next-pane",
      label: "Focus Next Pane",
      category: "Navigation",
      shortcut: key(kb.nextPane),
      icon: <Columns size={16} />,
      perform: ctx.focusNextPane,
    },
    {
      id: "prev-pane",
      label: "Focus Previous Pane",
      category: "Navigation",
      shortcut: key(kb.prevPane),
      icon: <Columns size={16} />,
      perform: ctx.focusPrevPane,
    },
    {
      id: "manage-workspaces",
      label: "Manage Named Workspaces & Sessions",
      category: "Workspaces",
      icon: <FolderOpen size={16} />,
      perform: ctx.openWorkspaces,
    },
    {
      id: "split-horizontal",
      label: "Split Pane Horizontally",
      category: "Workspaces",
      shortcut: key(kb.splitHorizontal),
      icon: <Rows size={16} />,
      perform: () => ctx.splitPane("horizontal"),
    },
    {
      id: "split-vertical",
      label: "Split Pane Vertically",
      category: "Workspaces",
      shortcut: key(kb.splitVertical),
      icon: <Columns size={16} />,
      perform: () => ctx.splitPane("vertical"),
    },
    {
      id: "close-pane",
      label: "Close Active Pane",
      category: "Workspaces",
      shortcut: key(kb.closePane),
      icon: <XCircle size={16} />,
      perform: ctx.closeActivePane,
    },
    {
      id: "toggle-music",
      label: "Music: Show / Hide Player",
      category: "Music",
      shortcut: key(kb.toggleMusic),
      icon: <Music size={16} />,
      perform: ctx.toggleMusic,
    },
    {
      id: "music-play-pause",
      label: "Music: Play / Pause",
      category: "Music",
      shortcut: key(kb.musicPlayPause),
      icon: <Play size={16} />,
      perform: () => ctx.musicCommand("kai-music-toggle-play"),
    },
    {
      id: "music-previous",
      label: "Music: Previous Song",
      category: "Music",
      shortcut: key(kb.musicPrevious),
      icon: <SkipBack size={16} />,
      perform: () => ctx.musicCommand("kai-music-previous"),
    },
    {
      id: "music-next",
      label: "Music: Next Song",
      category: "Music",
      shortcut: key(kb.musicNext),
      icon: <SkipForward size={16} />,
      perform: () => ctx.musicCommand("kai-music-next"),
    },
    {
      id: "music-mute",
      label: "Music: Mute / Unmute",
      category: "Music",
      shortcut: key(kb.musicMute),
      icon: <VolumeX size={16} />,
      perform: () => ctx.musicCommand("kai-music-mute"),
    },
    {
      id: "rename-session",
      label: "Rename Active Session / Tab",
      category: "Terminal",
      icon: <Edit3 size={16} />,
      perform: ctx.renameActiveTab,
    },
    {
      id: "open-editor",
      label: "Open Project in Code Editor",
      category: "Project",
      icon: <Code size={16} />,
      perform: ctx.openEditor,
    },
    {
      id: "git-status",
      label: "Git: Show Status List",
      category: "Git",
      icon: <Activity size={16} />,
      perform: ctx.showGitStatus,
    },
    {
      id: "review-changes",
      label: "Git: Review Changes & Diff",
      category: "Git",
      shortcut: key(REVIEW_CHANGES_BINDING),
      icon: <GitCompare size={16} />,
      perform: ctx.reviewChanges,
    },
    {
      id: "check-updates",
      label: "Check for Application Updates",
      category: "Help",
      icon: <Activity size={16} />,
      perform: ctx.checkUpdates,
    },
    {
      id: "close-tab",
      label: "Close Active Terminal Session",
      category: "Terminal",
      shortcut: key(kb.closeTab),
      icon: <XCircle size={16} />,
      perform: ctx.closeActiveTab,
    },
    {
      id: "search-terminal",
      label: "Search Terminal Output",
      category: "View",
      shortcut: key(kb.search),
      icon: <Search size={16} />,
      perform: ctx.toggleSearch,
    },
    {
      id: "copy-selection",
      label: "Copy Selection",
      category: "Edit",
      shortcut: key(fixed.copy),
      icon: <Copy size={16} />,
      perform: ctx.copySelection,
    },
    {
      id: "paste-clipboard",
      label: "Paste from Clipboard",
      category: "Edit",
      shortcut: key(fixed.paste),
      icon: <ClipboardPaste size={16} />,
      perform: ctx.pasteClipboard,
    },
    {
      id: "clear-terminal",
      label: "Clear Active Terminal Screen",
      category: "Terminal",
      shortcut: key(fixed.clearTerminal),
      icon: <Trash2 size={16} />,
      perform: ctx.clearTerminal,
    },
    {
      id: "ai-cli",
      label: "Open AI CLI Providers",
      category: "AI",
      icon: <Bot size={16} />,
      perform: ctx.openAiCli,
    },
    {
      id: "diagnostics",
      label: "Open Diagnostics & Recovery",
      category: "Help",
      icon: <Activity size={16} />,
      perform: ctx.openDiagnostics,
    },
    {
      id: "dependencies",
      label: "Set Up Dependencies (Git, Node.js, AI CLIs)",
      category: "Help",
      icon: <PackagePlus size={16} />,
      perform: ctx.openDependencies,
    },
    {
      id: "keyboard-shortcuts",
      label: "Keyboard Shortcuts (view and change)",
      category: "Help",
      icon: <Keyboard size={16} />,
      perform: ctx.openShortcutSettings,
    },
    {
      id: "open-settings",
      label: "Open Terminal Preferences",
      category: "Preferences",
      shortcut: key(kb.settings),
      icon: <Settings size={16} />,
      perform: ctx.openSettings,
    },
  ];
}
