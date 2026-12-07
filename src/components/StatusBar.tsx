import { FC, useEffect, useMemo, useRef, useState } from "react";
import { ShellPicker } from "./ShellPicker";
import { PopupMenu, type MenuEntry } from "./PopupMenu";
import type { ShellProfile } from "../types/terminal";
import type { InstalledEditor } from "../services/projectService";
import { MUSIC_PROGRESS_EVENT } from "../services/musicService";
import { withKeys, type MusicHintId } from "../services/shortcuts";
import {
  GitBranch,
  ArrowUpCircle,
  ChevronUp,
  Code,
  Terminal,
  RefreshCw,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Volume2,
  VolumeX,
  Music,
} from "lucide-react";

export interface MusicFooterState {
  title: string | null;
  videoId?: string | null;
  thumbnail?: string | null;
  playing: boolean;
  muted: boolean;
  progress: number;
}

/**
 * The footer's thin playback bar. `percent` is the whole-number progress kept
 * in app state; the player also broadcasts the exact position, which this bar
 * follows on its own so it moves continuously without re-rendering the app.
 */
const MusicMiniProgress: FC<{ percent: number }> = ({ percent }) => {
  const [exact, setExact] = useState<number | null>(null);
  useEffect(() => {
    const onProgress = (e: Event) => {
      const value = (e as CustomEvent<number>).detail;
      if (typeof value === "number" && Number.isFinite(value)) setExact(value);
    };
    window.addEventListener(MUSIC_PROGRESS_EVENT, onProgress);
    return () => window.removeEventListener(MUSIC_PROGRESS_EVENT, onProgress);
  }, []);
  const shown = Math.max(0, Math.min(100, exact ?? percent));
  return (
    <span className="music-mini-progress" aria-hidden="true">
      <i style={{ width: `${shown}%` }} />
    </span>
  );
};

interface StatusBarProps {
  gitBranch: string | null;
  gitDirty: boolean;
  gitRepoRoot?: string | null;
  projectDir: string;
  appVersion: string;
  updateAvailable: boolean;
  latestVersion?: string | null;
  isCheckingUpdates?: boolean;
  onCheckUpdates?: () => void;
  onViewUpdate?: () => void;
  mode?: string;
  /**
   * Opens the project in an editor (undefined = Settings default / auto-detect).
   * When set, the Code Mode / Terminal pill is a button that does this, with a
   * caret beside it to choose among the detected editors.
   */
  onOpenEditor?: (editorBinary?: string) => void;
  editorPath?: string;
  installedEditors?: InstalledEditor[];
  isLoadingEditors?: boolean;
  /** Re-detects installed editors; called each time the editor menu opens. */
  onRefreshEditors?: () => void;
  /** Detected shells and the focused terminal's shell (the footer shell picker). */
  shells?: ShellProfile[];
  currentShell?: ShellProfile;
  /** Run the focused terminal's next commands in another shell, never stopping running work. */
  onChangeShell?: (shell: ShellProfile) => void;
  /** Re-probe git for the active pane + re-sync Code Mode (footer refresh button). */
  onRefreshGit?: () => void;
  isRefreshingGit?: boolean;
  /** Opens the Git Changes Review & Diff modal (clicking the branch badge). */
  onOpenGitChanges?: () => void;
  music?: MusicFooterState | null;
  onToggleMusicPanel?: () => void;
  /** True while the YouTube Music drawer is open (drives aria-expanded/title). */
  musicOpen?: boolean;
  onMusicPlayPause?: () => void;
  onMusicPrevious?: () => void;
  onMusicNext?: () => void;
  onMusicMute?: () => void;
  /** The current music shortcuts as display text, shown in the button tooltips. */
  musicShortcuts?: Record<MusicHintId, string>;
}

/** Menu entries for the editor picker beside the mode pill. */
function buildEditorEntries(
  onOpenEditor: (editorBinary?: string) => void,
  installedEditors: InstalledEditor[],
  isLoadingEditors: boolean,
  editorPath?: string
): MenuEntry[] {
  if (installedEditors.length > 1) {
    return [
      { kind: "heading", id: "editor-heading", label: "Open project in" },
      ...installedEditors.map<MenuEntry>((ed) => ({
        id: `editor-${ed.id}`,
        label: ed.name,
        detail: ed.path,
        icon: <Code size={14} />,
        onSelect: () => onOpenEditor(ed.path || ed.binary),
      })),
      {
        id: "editor-default",
        label: editorPath ? `Default (${editorPath})` : "Default (auto-detect)",
        icon: <Code size={14} />,
        onSelect: () => onOpenEditor(undefined),
      },
    ];
  }
  const only = installedEditors[0];
  return [
    {
      id: "editor-default",
      label: only ? `Open project in ${only.name}` : "Open project in editor",
      detail: isLoadingEditors ? "Detecting editors…" : only?.path,
      icon: <Code size={14} />,
      onSelect: () => onOpenEditor(only ? only.path || only.binary : undefined),
    },
  ];
}

/**
 * Always-visible bottom status bar. It only reports: the focused terminal's shell
 * (click to change it), mode (click to open the project in the editor; the caret
 * beside it picks the editor) and git branch (click
 * opens the Changes Review & Diff modal) on the left;
 * the music mini-player (while one is active), the app version (or an update chip
 * when an update exists) and the "check for updates" button on the right.
 */
export const StatusBar: FC<StatusBarProps> = ({
  gitBranch,
  gitDirty,
  gitRepoRoot,
  projectDir,
  appVersion,
  updateAvailable,
  latestVersion,
  isCheckingUpdates = false,
  onCheckUpdates,
  onViewUpdate,
  mode = "terminal",
  onOpenEditor,
  editorPath,
  installedEditors = [],
  isLoadingEditors = false,
  onRefreshEditors,
  shells = [],
  currentShell,
  onChangeShell,
  onRefreshGit,
  isRefreshingGit = false,
  onOpenGitChanges,
  music = null,
  onToggleMusicPanel,
  musicOpen = false,
  onMusicPlayPause,
  onMusicPrevious,
  onMusicNext,
  onMusicMute,
  musicShortcuts,
}) => {
  const repoName = gitRepoRoot
    ? gitRepoRoot.split(/[/\\]/).filter(Boolean).pop() || gitRepoRoot
    : null;

  const editorEntries = useMemo<MenuEntry[]>(
    () =>
      onOpenEditor
        ? buildEditorEntries(onOpenEditor, installedEditors, isLoadingEditors, editorPath)
        : [],
    [onOpenEditor, installedEditors, isLoadingEditors, editorPath]
  );

  const isCode = mode === "code";
  const modeHint = isCode
    ? "Code Mode — project intelligence active for this terminal. It ends when the agent exits or you run `kai stop`."
    : "Terminal mode — this folder is not in an active Code Mode project. Run `kai <agent>` (e.g. `kai claude`) or `kai graph init` in a project to enter Code Mode.";
  const modeLabel = isCode ? "Code Mode active" : "Terminal mode";
  const modePillClass = `status-mode-pill${isCode ? "" : " status-mode-terminal"}`;
  const modePillContent = (
    <>
      {isCode ? <Code size={12} aria-hidden="true" /> : <Terminal size={12} aria-hidden="true" />}
      <span>{isCode ? "Code Mode" : "Terminal"}</span>
    </>
  );

  const [dragX, setDragX] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("kai_music_footer_drag_x");
      return saved ? parseFloat(saved) : 0;
    } catch {
      return 0;
    }
  });
  // Mirror of dragX for pointer handlers (avoids stale closures: the
  // persisted value must be the position at pointer-up, not the render's).
  const dragXRef = useRef<number>(dragX);
  const dragStartXRef = useRef<number | null>(null);
  const dragInitialXRef = useRef<number>(0);
  // Drag bounds measured at drag start so the pill never overlaps the other
  // footer widgets (left cluster on the left, version/update on the right).
  const dragMinXRef = useRef(0);
  const dragMaxXRef = useRef(0);
  // True once a pointer gesture moved more than 2px — used to swallow the
  // trailing click so dragging never opens the player panel.
  const didDragRef = useRef(false);

  // Drag starts on the pill itself — including the title button, which is
  // the widest surface — while the three control buttons (play/next/mute)
  // stay click-only. A gesture that moves >2px sets didDragRef, and every
  // click path checks it so dragging never opens the player. The cursor is
  // left as the normal default; no grab/grabbing indicator is shown.
  const onMiniPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Only the primary button starts a drag.
    if (e.button !== 0) return;
    // The small control buttons are click-only: never start a drag on them.
    if ((e.target as HTMLElement).closest(".status-check-btn")) return;
    didDragRef.current = false;
    dragStartXRef.current = e.clientX;
    dragInitialXRef.current = dragXRef.current;
    // Drag bounds: right limit is the original slot (version/update widgets
    // live there), left limit is the measured left-cluster edge.
    const pillRect = e.currentTarget.getBoundingClientRect();
    const footer = e.currentTarget.closest(".status-bar");
    const leftCluster = footer?.querySelector(".status-left");
    const leftEdge = leftCluster ? leftCluster.getBoundingClientRect().right + 12 : -Infinity;
    dragMinXRef.current = Math.min(
      dragInitialXRef.current,
      dragInitialXRef.current + Math.min(0, leftEdge - pillRect.left)
    );
    dragMaxXRef.current = 0;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // No capture: move/up on the pill still work for mouse.
    }
  };

  const onMiniPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartXRef.current === null) return;
    const delta = e.clientX - dragStartXRef.current;
    if (Math.abs(delta) > 2) didDragRef.current = true;
    const newX = Math.max(
      dragMinXRef.current,
      Math.min(dragMaxXRef.current, dragInitialXRef.current + delta)
    );
    dragXRef.current = newX;
    setDragX(newX);
  };

  const endMiniDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (dragStartXRef.current === null) return;
    dragStartXRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Nothing is held (already released, or never captured): nothing to undo.
    }
    try {
      localStorage.setItem("kai_music_footer_drag_x", String(dragXRef.current));
    } catch {
      // Storage unavailable or full: the setting just is not remembered.
    }
  };

  const handleMusicToggle = () => {
    onToggleMusicPanel?.();
  };

  const thumbUrl =
    music?.thumbnail ||
    (music?.videoId
      ? `https://i.ytimg.com/vi/${encodeURIComponent(music.videoId)}/mqdefault.jpg`
      : null);
  const [thumbError, setThumbError] = useState(false);
  const prevThumbRef = useRef<string | null>(null);
  if (thumbUrl !== prevThumbRef.current) {
    prevThumbRef.current = thumbUrl;
    if (thumbError) {
      setThumbError(false);
    }
  }

  return (
    // Not a live region: music titles and git refreshes would be read out
    // constantly. Update results are announced by their own toast / notice.
    <footer className="status-bar" aria-label="Application status bar">
      <div className="status-left">
        {onChangeShell && (
          <>
            <ShellPicker shells={shells} current={currentShell} onChange={onChangeShell} />
            <span className="status-sep" aria-hidden="true" />
          </>
        )}
        {/* The agent owns Code Mode (it ends when `kai <agent>` exits or `kai stop`
            runs), so the pill never toggles the mode: clicking it opens the
            project in the editor instead. */}
        {(isCode || projectDir) &&
          (onOpenEditor ? (
            <span className="status-mode-wrap">
              <button
                type="button"
                className={modePillClass}
                onClick={() => onOpenEditor(undefined)}
                title={`${modeHint}\nClick to open the project in your editor.`}
                aria-label={`${modeLabel}. Open project in editor`}
              >
                {modePillContent}
              </button>
              <PopupMenu
                label="Choose editor"
                align="start"
                side="up"
                entries={editorEntries}
                onOpen={onRefreshEditors}
                trigger={({ open, toggle, props }) => (
                  <button
                    type="button"
                    className={`status-mode-caret${open ? " is-open" : ""}`}
                    onClick={toggle}
                    title="Choose which editor to open"
                    aria-label="Choose editor"
                    {...props}
                  >
                    <ChevronUp size={10} aria-hidden="true" />
                  </button>
                )}
              />
            </span>
          ) : (
            <span className={modePillClass} title={modeHint} aria-label={modeLabel}>
              {modePillContent}
            </span>
          ))}
        {gitBranch ? (
          <div className="status-git-wrap">
            {onOpenGitChanges ? (
              <button
                type="button"
                className={`status-git-btn status-git-btn-clickable${
                  gitDirty ? " is-dirty" : " is-clean"
                }`}
                onClick={onOpenGitChanges}
                title={
                  `Git branch: ${gitBranch}${gitDirty ? " (uncommitted changes)" : " (clean)"}` +
                  (gitRepoRoot ? `\nRepo: ${gitRepoRoot}` : "") +
                  "\nClick to review changes (Ctrl+Shift+G)"
                }
                aria-label={`Git branch ${gitBranch}${
                  gitDirty ? ", uncommitted changes" : ", clean"
                }. Open changes review (${gitRepoRoot ?? "repo"})`}
              >
                <GitBranch size={13} aria-hidden="true" />
                <span className="status-git-branch">{gitBranch}</span>
                <span
                  className={`status-git-dot${gitDirty ? " dirty" : ""}`}
                  title={gitDirty ? "Uncommitted changes" : "Clean"}
                  aria-hidden="true"
                />
                {repoName && <span className="status-git-repo">({repoName})</span>}
              </button>
            ) : (
              <span
                className={`status-git-btn${gitDirty ? " is-dirty" : " is-clean"} is-display`}
                title={
                  `Git branch: ${gitBranch}${gitDirty ? " (uncommitted changes)" : " (clean)"}` +
                  (gitRepoRoot ? `\nRepo: ${gitRepoRoot}` : "")
                }
                aria-label={`Git branch ${gitBranch}${gitDirty ? ", uncommitted changes" : ", clean"}`}
              >
                <GitBranch size={13} aria-hidden="true" />
                <span className="status-git-branch">{gitBranch}</span>
                <span
                  className={`status-git-dot${gitDirty ? " dirty" : ""}`}
                  title={gitDirty ? "Uncommitted changes" : "Clean"}
                  aria-hidden="true"
                />
                {repoName && <span className="status-git-repo">({repoName})</span>}
              </span>
            )}
            {onRefreshGit && (
              <button
                type="button"
                className="status-check-btn"
                onClick={onRefreshGit}
                disabled={isRefreshingGit}
                title={isRefreshingGit ? "Refreshing git status…" : "Refresh git status"}
                aria-label={isRefreshingGit ? "Refreshing git status" : "Refresh git status"}
              >
                <RefreshCw size={12} aria-hidden="true" className={isRefreshingGit ? "spin" : ""} />
              </button>
            )}
          </div>
        ) : (
          <span
            className="status-git-empty"
            title={
              projectDir
                ? "Current directory is not a git repository"
                : "Open a project directory to see git status"
            }
          >
            <GitBranch size={13} aria-hidden="true" />
            <span>{projectDir ? "No git repo" : "No project open"}</span>
            {onRefreshGit && projectDir && (
              <button
                type="button"
                className="status-check-btn"
                onClick={onRefreshGit}
                disabled={isRefreshingGit}
                title={isRefreshingGit ? "Refreshing git status…" : "Refresh git status"}
                aria-label={isRefreshingGit ? "Refreshing git status" : "Refresh git status"}
                style={{ marginLeft: 4 }}
              >
                <RefreshCw size={12} aria-hidden="true" className={isRefreshingGit ? "spin" : ""} />
              </button>
            )}
          </span>
        )}
      </div>

      <div className="status-right">
        {music && (
          <div
            className="music-mini"
            role="group"
            aria-label="YouTube Music player"
            style={dragX ? { transform: `translateX(${dragX}px)` } : undefined}
            title={withKeys(
              "YouTube Music — click to open player, drag to move it in the footer",
              musicShortcuts?.toggle
            )}
            onPointerDown={onMiniPointerDown}
            onPointerMove={onMiniPointerMove}
            onPointerUp={endMiniDrag}
            onPointerCancel={endMiniDrag}
            onClick={(e) => {
              // A drag must never register as a click (panel would open).
              if (didDragRef.current) {
                didDragRef.current = false;
                return;
              }
              const target = e.target as HTMLElement;
              if (target.closest("button") || target.closest(".status-check-btn")) {
                return;
              }
              handleMusicToggle();
            }}
          >
            <button
              type="button"
              className="music-mini-main"
              onClick={(e) => {
                // A drag that started on this button must not open the player.
                if (didDragRef.current) {
                  didDragRef.current = false;
                  return;
                }
                e.stopPropagation();
                handleMusicToggle();
              }}
              title={music.title ?? (musicOpen ? "Close YouTube Music" : "Open YouTube Music")}
              aria-label={music.title ?? "YouTube Music"}
              aria-expanded={musicOpen}
              aria-controls="kai-music-modal"
            >
              <span className="music-mini-art" aria-hidden="true">
                {thumbUrl && !thumbError ? (
                  <img
                    src={thumbUrl}
                    alt=""
                    className="music-mini-thumb"
                    onError={() => setThumbError(true)}
                  />
                ) : (
                  <Music size={12} aria-hidden="true" />
                )}
              </span>
              <span className="music-mini-title">{music.title ?? "YouTube Music"}</span>
            </button>
            <button
              type="button"
              className="status-check-btn"
              onClick={onMusicPlayPause}
              title={withKeys("Play / pause", musicShortcuts?.playPause)}
              aria-label={music.playing ? "Pause music" : "Play music"}
            >
              {music.playing ? (
                <Pause size={12} aria-hidden="true" />
              ) : (
                <Play size={12} aria-hidden="true" />
              )}
            </button>
            <button
              type="button"
              className="status-check-btn"
              onClick={onMusicPrevious}
              title={withKeys("Previous song", musicShortcuts?.previous)}
              aria-label="Previous song"
            >
              <SkipBack size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="status-check-btn"
              onClick={onMusicNext}
              title={withKeys("Next song", musicShortcuts?.next)}
              aria-label="Next song"
            >
              <SkipForward size={12} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="status-check-btn"
              onClick={onMusicMute}
              title={withKeys("Mute / unmute", musicShortcuts?.mute)}
              aria-label={music.muted ? "Unmute music" : "Mute music"}
              aria-pressed={music.muted}
            >
              {music.muted ? (
                <VolumeX size={12} aria-hidden="true" />
              ) : (
                <Volume2 size={12} aria-hidden="true" />
              )}
            </button>
            <MusicMiniProgress percent={music.progress} />
          </div>
        )}
        {updateAvailable && latestVersion ? (
          <button
            type="button"
            className="status-update-available"
            onClick={onViewUpdate}
            title={`Update available: v${appVersion} → v${latestVersion}. Click to update now.`}
            aria-label={`Update available, version ${latestVersion}. Update now.`}
          >
            <ArrowUpCircle size={13} aria-hidden="true" />
            <span>
              v{appVersion} → v{latestVersion}
            </span>
          </button>
        ) : (
          <span className="status-version" title={`Kai Terminal v${appVersion}`}>
            v{appVersion}
          </span>
        )}
        <button
          type="button"
          className="status-check-btn"
          onClick={onCheckUpdates}
          disabled={isCheckingUpdates || !onCheckUpdates}
          title={isCheckingUpdates ? "Checking for updates…" : "Check for updates"}
          aria-label={isCheckingUpdates ? "Checking for updates" : "Check for updates"}
        >
          <RefreshCw size={12} aria-hidden="true" className={isCheckingUpdates ? "spin" : ""} />
        </button>
      </div>
    </footer>
  );
};
