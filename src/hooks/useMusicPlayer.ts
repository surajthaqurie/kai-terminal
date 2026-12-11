import { useCallback, useState } from "react";
import { SettingsService } from "../services/settingsService";
import { videoThumbnail } from "../services/musicService";

const PINNED_KEY = "kai_music_pinned";

/** Transport events that do nothing until a song is loaded. */
const NEEDS_A_SONG: ReadonlySet<string> = new Set([
  "kai-music-toggle-play",
  "kai-music-next",
  "kai-music-previous",
]);

interface MusicTrackInfo {
  title?: string | null;
  videoId?: string | null;
  thumbnail?: string | null;
}

/**
 * Music Time state shared by the footer mini-player and the (always-mounted
 * while enabled) MusicPanel. Footer + shortcuts dispatch window events the
 * panel listens to, so playback survives panel close and the footer works
 * while the drawer is hidden.
 */
export function useMusicPlayer({
  showMusicPlayer,
  available = true,
  enablePlayer,
}: {
  showMusicPlayer: boolean | undefined;
  /** False in extra terminal windows: the player lives in the first window only. */
  available?: boolean;
  /** Switches the player on in Settings (persisted), for the user actions below. */
  enablePlayer?: () => void;
}) {
  const [isOpen, setIsOpen] = useState<boolean>(() => {
    try {
      return localStorage.getItem(PINNED_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [title, setTitle] = useState<string | null>(null);
  const [videoId, setVideoId] = useState<string | null>(null);
  const [thumbnail, setThumbnail] = useState<string | null>(null);
  const [playing, setPlaying] = useState<boolean>(false);
  const [progress, setProgress] = useState<number>(0);
  const [muted, setMuted] = useState<boolean>(() =>
    Boolean(SettingsService.loadSettings().musicStartMuted)
  );

  const dispatchEvent = useCallback((name: string) => {
    try {
      window.dispatchEvent(new CustomEvent(name));
    } catch {
      // ignore
    }
  }, []);

  const togglePanel = useCallback(() => setIsOpen((prev) => !prev), []);

  const closePanel = useCallback(() => setIsOpen(false), []);

  const openPanel = useCallback(() => setIsOpen(true), []);

  /**
   * Transport command from the footer buttons or a global shortcut. Play, next
   * and previous need a song: with nothing loaded the panel ignores them, so
   * (when the player is enabled) open the drawer to let the user pick one
   * instead of leaving a button or shortcut that silently does nothing.
   */
  const transport = useCallback(
    (name: string) => {
      if (showMusicPlayer && !title && NEEDS_A_SONG.has(name)) setIsOpen(true);
      dispatchEvent(name);
    },
    [showMusicPlayer, title, dispatchEvent]
  );

  const playPause = useCallback(() => transport("kai-music-toggle-play"), [transport]);

  /**
   * The footer button or the Show / hide shortcut. Opening the player for the first time also
   * switches it on in Settings, so the footer mini-player and its shortcuts stay available after
   * the panel closes.
   */
  const togglePanelFromUser = useCallback(() => {
    if (!available) return;
    const opening = !isOpen;
    setIsOpen((prev) => !prev);
    if (opening && !showMusicPlayer) enablePlayer?.();
  }, [available, isOpen, showMusicPlayer, enablePlayer]);

  /**
   * Play / pause / next / previous / mute chosen in the command palette. That is a deliberate
   * pick, so with the player switched off it does what the user is after: switch the player on
   * and open it to choose a song, rather than doing nothing. (The global shortcuts use
   * `transport`, which stays a no-op while the player is off, so a stray key never pops it up.)
   */
  const command = useCallback(
    (name: string) => {
      if (!available) return;
      if (!showMusicPlayer) {
        enablePlayer?.();
        setIsOpen(true);
        return;
      }
      transport(name);
    },
    [available, showMusicPlayer, enablePlayer, transport]
  );

  const handleTrackChange = useCallback((track: MusicTrackInfo | null, isPlaying: boolean) => {
    setTitle(track?.title ?? null);
    setVideoId(track?.videoId ?? null);
    setThumbnail(track?.thumbnail ?? videoThumbnail(track?.videoId));
    setPlaying(isPlaying);
  }, []);

  /** Footer mini-player model; null hides it when the player is disabled. */
  const footerState = showMusicPlayer
    ? { title, videoId, thumbnail, playing, muted, progress }
    : null;

  return {
    isOpen,
    muted,
    setMuted,
    footerState,
    dispatchEvent,
    togglePanel,
    closePanel,
    openPanel,
    transport,
    togglePanelFromUser,
    command,
    playPause,
    handleTrackChange,
    setProgress,
  };
}
