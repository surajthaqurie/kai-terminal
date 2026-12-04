import {
  FC,
  KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  ChevronLeft,
  Contrast,
  ExternalLink,
  Heart,
  ListMusic,
  Maximize2,
  Minimize2,
  Minus,
  Music,
  Pause,
  PictureInPicture2,
  Pin,
  PinOff,
  Play,
  Repeat,
  Repeat1,
  Search,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
  WifiOff,
  X,
} from "lucide-react";
import { useCallPause } from "../../hooks/useCallPause";
import { useDraggableDialog, type DraggableDialogOptions } from "../../hooks/useDraggableDialog";
import { hasOpenModal } from "../../hooks/useModalBehavior";
import {
  PIP_EVENTS,
  closeMusicPip,
  emitPip,
  listenPip,
  openMusicPip,
  pipOpacity,
  type PipAction,
  type PipState,
} from "../../services/musicPip";
import { isTauriAvailable } from "../../services/ptyService";
import { isTypingTarget, withKeys, type MusicHintId } from "../../services/shortcuts";
import { openExternalUrl } from "../../services/updateService";
import {
  MusicTrack,
  MUSIC_PROGRESS_EVENT,
  canControlEmbed,
  isYouTubeEmbedOrigin,
  YOUTUBE_LISTENING_HANDSHAKE,
  YouTubeCommand,
  type YouTubePlayerTelemetry,
  type YouTubeVideoResult,
  clearLegacyQueue,
  describePlayerError,
  embedSrcForTrack,
  fetchPlaylistVideos,
  hasNextItem,
  isMixPlaylist,
  isFavoriteTrack,
  loadFavorites,
  parseYouTubePlayerMessage,
  preconnectMusicEmbed,
  progressPercent,
  relatedSearchSeed,
  resolveInputToTrack,
  saveFavorites,
  searchYouTubeVideos,
  toggleFavoriteTrack,
  watchUrlForTrack,
  youtubeCommand,
} from "../../services/musicService";

interface MusicPanelProps {
  startMuted: boolean;
  onClose: () => void;
  /** True while the drawer is open — focuses the search box on open. */
  open?: boolean;
  onTrackChange?: (track: MusicTrack | null, playing: boolean) => void;
  onMutedChange?: (muted: boolean) => void;
  /** Whole-number playback percentage (0-100), reported only when it changes. */
  onProgressChange?: (percent: number) => void;
  /** Ask the host to open the drawer (e.g. so a playback error is visible). */
  onRequestOpen?: () => void;
  /** The current global music shortcuts, shown in the button tooltips. */
  shortcutHints?: Record<MusicHintId, string>;
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

/** Songs shown per page in the playlist drawer before "Load more". */
const PLAYLIST_PAGE_SIZE = 12;
/** Longest a rebuilt embed may show "buffering" while waiting for its first report. */
const RESUME_GAP_MAX_MS = 5000;
/** How long a paused embed stays muted while it is nudged to its exact fraction. */
const PAUSED_SEEK_RESTORE_MS = 1500;
/** Longest the docked embed keeps playing while the mini window's embed loads. */
const PIP_HANDOFF_MAX_MS = 8000;
/** Previous restarts the song once it has played longer than this (seconds). */
const PREVIOUS_RESTART_SECONDS = 3;
/** Next shows its "working" state only when finding the song takes longer than this. */
const NEXT_BUSY_DELAY_MS = 250;
/**
 * The player moves by its header like the other dialogs, but keeps its own
 * resize grips and size, and can go back flush into its docked corner (the
 * right edge, just above the 30px status bar).
 */
const PANEL_DRAG: DraggableDialogOptions = { ownSize: true, margin: { right: 0, bottom: 30 } };

/**
 * Music Time drawer (272px): one search box, the YouTube video, and four
 * buttons (play/pause, next, mute, open in browser). YouTube owns search,
 * playlists and "next"; nothing is stored locally. The panel stays mounted
 * while enabled so audio survives closing the drawer.
 */
export const MusicPanel: FC<MusicPanelProps> = ({
  startMuted,
  onClose,
  open = true,
  onTrackChange,
  onMutedChange,
  onProgressChange,
  onRequestOpen,
  shortcutHints,
}) => {
  const [query, setQuery] = useState("");
  const [track, setTrack] = useState<MusicTrack | null>(null);
  const [searchResults, setSearchResults] = useState<MusicTrack[]>([]);
  const [queue, setQueue] = useState<MusicTrack[]>([]);
  // Fetched YouTube playlist songs (drawer in playlist mode), paginated in
  // windows of PLAYLIST_PAGE_SIZE via the "Load more" control.
  const [playlistItems, setPlaylistItems] = useState<MusicTrack[]>([]);
  const [playlistLoading, setPlaylistLoading] = useState(false);
  const [playlistVisible, setPlaylistVisible] = useState(PLAYLIST_PAGE_SIZE);
  const [suggestLoading, setSuggestLoading] = useState(false);
  const [showNextList, setShowNextList] = useState<boolean>(false);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerMode, setDrawerMode] = useState<"queue" | "search" | "favorites">("queue");
  const [playing, setPlaying] = useState(false);
  // YouTube playerState 3 (buffering).
  const [buffering, setBuffering] = useState(false);
  // YouTube `onError` code for the CURRENT embed (cleared when it reloads):
  // the video cannot play, so Play must explain why instead of toggling.
  const [playbackError, setPlaybackError] = useState<number | null>(null);
  const [muted, setMuted] = useState(startMuted);
  const [isPinned, setIsPinned] = useState<boolean>(() => {
    try {
      return localStorage.getItem("kai_music_pinned") === "true";
    } catch {
      return false;
    }
  });
  const [volume, setVolume] = useState<number>(() => {
    try {
      const v = localStorage.getItem("kai_music_volume");
      if (v !== null) return Math.max(0, Math.min(100, parseInt(v, 10)));
    } catch {
      // Storage unavailable (private mode, blocked): fall back to the default below.
    }
    return 75;
  });
  const [loop, setLoop] = useState(false);
  // Loop bookkeeping: the embed bakes native `loop=1` into its URL only at
  // load time (the most reliable repeat). Toggling loop mid-song must never
  // rebuild the iframe (that restarts the song) — the ended-state handler
  // replays instead — except switching loop OFF when the live embed carries
  // native loop, which a command cannot cancel: that one rebuild preserves
  // the position through the `start` URL param instead of restarting.
  const [embedReloadNonce, setEmbedReloadNonce] = useState(0);
  const nativeLoopRef = useRef(false);
  // The embed URL takes whole seconds; `resumeExactRef` keeps the fraction.
  const rebuildStartRef = useRef(0);
  const resumeExactRef = useRef<number | null>(null);
  // True while a rebuilt embed that resumes a playing song has not reported
  // yet: the gap between the old embed going away and the new one answering.
  const resumingRef = useRef(false);
  // Set while a paused embed is being nudged to its exact fraction: it is
  // muted for the moment the seek may start it, and this undoes that.
  const restoreAfterPausedSeekRef = useRef<(() => void) | null>(null);
  // Loop was switched off while the embed carries native loop. Rebuilding the
  // iframe there and then cut the sound mid-song (YouTube reloads from
  // scratch), so the song plays on and the switch happens when it ends.
  const loopOffPendingRef = useRef(false);
  // When the user last moved the position themselves (seek bar, restart), so a
  // jump back to the start is not taken for the embed looping on its own.
  const manualSeekAtRef = useRef(Number.NEGATIVE_INFINITY);
  // A Next is still finding its song (a list fetch or a related-songs search can
  // take seconds): further presses are ignored instead of stacking searches
  // that each reload the player, and the button shows it is working.
  const nextBusyRef = useRef(false);
  const [advancing, setAdvancing] = useState(false);
  // Favorite songs, persisted in localStorage; the heart button in the
  // controls and the Favorites tab in the drawer both drive this list.
  const [favorites, setFavorites] = useState<MusicTrack[]>(() => loadFavorites());
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [online, setOnline] = useState(isOnline);
  const [notice, setNotice] = useState<string | null>(null);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const lastPercentRef = useRef(0);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const currentTimeRef = useRef(currentTime);
  currentTimeRef.current = currentTime;
  // True while the video lives in the detached picture-in-picture window: this
  // panel then renders no iframe and relays commands/telemetry through events.
  const [pipActive, setPipActive] = useState(false);
  const pipActiveRef = useRef(false);
  pipActiveRef.current = pipActive;
  // The embed URL the mini window shows (its own resume point, not this panel's).
  const [pipSrc, setPipSrc] = useState<string | null>(null);
  // While the mini window is open the docked embed stays loaded, paused and
  // hidden ("parked"), so bringing the video back is a seek + play instead of a
  // full YouTube reload. This is the src it holds; null when it was not kept.
  const [keptMainSrc, setKeptMainSrc] = useState<string | null>(null);
  const keptMainSrcRef = useRef<string | null>(null);
  const keptVideoIdRef = useRef<string | null>(null);
  // Pop-out handoff: a playing song keeps playing in the parked embed while the
  // mini window's embed loads muted; it takes over once it actually plays, so
  // there is no silent gap while the new window and YouTube load.
  const [pipHandoff, setPipHandoff] = useState(false);
  const pipHandoffRef = useRef(false);
  const handoffTimerRef = useRef<number | undefined>(undefined);
  // Last position the docked embed reported, and when (performance.now()).
  const mainClockRef = useRef({ time: 0, at: 0 });
  // The video the embed is really on. A YouTube Music link or playlist advances
  // inside the embed, so this drifts from `track.videoId` (the list's first song).
  const liveVideoIdRef = useRef<string | null>(null);
  const lastTrackKeyRef = useRef<string | null>(null);
  const volumeRef = useRef(volume);
  volumeRef.current = volume;
  const loopRef = useRef(loop);
  loopRef.current = loop;
  const queueRef = useRef(queue);
  queueRef.current = queue;
  // Previous-button history: every track switch snapshots the song that was
  // playing, so Previous walks back through it. A ref (no re-render needed —
  // the button stays enabled whenever something is playing).
  const historyRef = useRef<MusicTrack[]>([]);
  // Songs Previous stepped back from, most recent last: Next returns to them
  // first (like a browser's Forward). Choosing any other song clears it.
  const forwardRef = useRef<MusicTrack[]>([]);
  // The first song YouTube reported for the current list: Previous only asks
  // the embed to step back once the list has moved past it.
  const listStartIdRef = useRef<string | null>(null);
  const trackRef = useRef(track);
  trackRef.current = track;
  // Auto-advance rate guard: an "ended" state can arrive twice (state event +
  // envelope); ignore repeats within 1.5 s so the queue never skips two songs.
  const lastAutoNextRef = useRef(0);

  /** The current track at the song a list is on now (YouTube may have moved
   *  on inside it), keeping the list so going back resumes it there. */
  const currentAtLive = useCallback((): MusicTrack | null => {
    const t = trackRef.current;
    const liveId = liveVideoIdRef.current;
    if (!t || !t.playlistId || !liveId || liveId === t.videoId) return t;
    return {
      ...t,
      videoId: liveId,
      thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(liveId)}/mqdefault.jpg`,
    };
  }, []);

  /** Snapshot the currently playing song onto the Previous-history stack.
   *  Called at switch time — before `setTrack` changes the current track.
   *  `clearForward: false` only for Next returning along the Forward stack. */
  const pushHistory = useCallback(
    (clearForward = true) => {
      if (clearForward) forwardRef.current = [];
      const cur = currentAtLive();
      // A bare playlist (no song known yet) would restart from its first song.
      if (!cur?.videoId) return;
      const last = historyRef.current[historyRef.current.length - 1];
      if (last && last.videoId === cur.videoId) return;
      // Bounded stack: keep the 50 most recent songs.
      historyRef.current = [...historyRef.current.slice(-49), cur];
    },
    [currentAtLive]
  );

  // Warm up the connection to the player's host only once the player is actually opened.
  useEffect(() => {
    if (open) preconnectMusicEmbed();
  }, [open]);

  // Focus the search box whenever the drawer opens so the footer toggle
  // feels like opening a real panel (and keyboard users land in context).
  useEffect(() => {
    if (open) {
      // Let the drawer finish displaying before focusing.
      const t = window.setTimeout(() => searchRef.current?.focus({ preventScroll: true }), 60);
      return () => window.clearTimeout(t);
    }
    return undefined;
  }, [open]);

  // Mute is applied at load through the URL and afterwards through commands,
  // so toggling it never reloads (restarts) the video. Native `loop=1` is
  // baked into the URL only at load time (the loop state the track starts
  // with); toggling loop mid-song does not rebuild the iframe, so it can
  // never restart playback.
  const src = useMemo(() => {
    if (!track) return null;
    // A rebuild of the same track resumes the song the list is on now, not the
    // list's first song; a new track starts fresh. Decided before the online
    // check so a song changed while offline never keeps the old live song.
    const key = `${track.videoId ?? ""}|${track.playlistId ?? ""}|${track.query}`;
    const rebuild = key === lastTrackKeyRef.current;
    lastTrackKeyRef.current = key;
    if (!rebuild) {
      liveVideoIdRef.current = track.videoId ?? null;
      listStartIdRef.current = track.videoId ?? null;
    }
    if (!online) return null;
    const start = rebuildStartRef.current;
    rebuildStartRef.current = 0;
    resumeExactRef.current = start > 0 && start % 1 !== 0 ? start : null;
    // A rebuild that resumes mid-song (loop-off, the video coming back from
    // the picture-in-picture window) must not start a paused song playing.
    const autoplay = start > 0 ? playingRef.current : true;
    resumingRef.current = start > 0 && autoplay;
    const liveId = liveVideoIdRef.current;
    const embedTrack =
      rebuild && liveId && liveId !== track.videoId ? { ...track, videoId: liveId } : track;
    return embedSrcForTrack(embedTrack, mutedRef.current, loopRef.current, start, autoplay);
    // Only the track's identity reloads the embed; a title update must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [track?.videoId, track?.playlistId, track?.query, online, embedReloadNonce]);
  const srcRef = useRef(src);
  srcRef.current = src;

  /** The current track, pointing at the song a list has advanced to. */
  const liveTrack = (): MusicTrack | null => {
    const t = trackRef.current;
    const id = liveVideoIdRef.current;
    return t && id && id !== t.videoId ? { ...t, videoId: id } : t;
  };

  /** Ends a pop-out handoff without touching either player. */
  const cancelHandoff = useCallback(() => {
    pipHandoffRef.current = false;
    window.clearTimeout(handoffTimerRef.current);
    setPipHandoff(false);
  }, []);

  /** The mini window's embed is ready: it takes over from the parked docked one. */
  const finishHandoff = useCallback(() => {
    if (!pipHandoffRef.current) return;
    cancelHandoff();
    const clock = mainClockRef.current;
    const elapsed =
      playingRef.current && clock.at > 0 ? Math.min(10, (performance.now() - clock.at) / 1000) : 0;
    frameRef.current?.contentWindow?.postMessage(youtubeCommand("pauseVideo"), "*");
    if (!pipActiveRef.current) return;
    const toPip = (func: YouTubeCommand, args: unknown = "") =>
      void emitPip(PIP_EVENTS.command, youtubeCommand(func, args));
    toPip("seekTo", [Math.max(0, clock.time + elapsed), true]);
    toPip("setVolume", [volumeRef.current]);
    toPip(mutedRef.current ? "mute" : "unMute");
    toPip(playingRef.current ? "playVideo" : "pauseVideo");
  }, [cancelHandoff]);

  // Track whether the live embed carries native loop, so switching loop off
  // knows it must rebuild (commands cannot cancel YouTube's own looping).
  useEffect(() => {
    nativeLoopRef.current = Boolean(src && loopRef.current && track?.videoId);
    // A new embed carries the loop setting of the moment: nothing is pending.
    loopOffPendingRef.current = false;
  }, [src, track?.videoId, track?.playlistId]);

  const sendCommand = useCallback((func: YouTubeCommand, args: unknown = "") => {
    const command = youtubeCommand(func, args);
    // During a pop-out handoff the parked docked embed is still the one playing.
    if (pipActiveRef.current && !pipHandoffRef.current) {
      // The iframe lives in the picture-in-picture window; it posts this on.
      void emitPip(PIP_EVENTS.command, command);
      return;
    }
    frameRef.current?.contentWindow?.postMessage(command, "*");
  }, []);

  // Older versions saved a queue locally; this version keeps nothing.
  useEffect(() => {
    clearLegacyQueue();
  }, []);

  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => {
      setOnline(false);
      setPlaying(false);
    };
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    return () => {
      window.removeEventListener("online", goOnline);
      window.removeEventListener("offline", goOffline);
    };
  }, []);

  useEffect(() => {
    onTrackChange?.(track, playing);
  }, [track, playing, onTrackChange]);

  useEffect(() => {
    onMutedChange?.(muted);
  }, [muted, onMutedChange]);

  // Real playback state: the embed (enablejsapi=1) posts currentTime /
  // duration / playerState / title once it receives the "listening"
  // handshake. Only messages from our own iframe window at trusted YouTube origins
  // are accepted.
  useEffect(() => {
    // `percent` is the whole number the app state keeps (it re-renders the app
    // when it changes); `exact` also goes out as a window event so the footer
    // bar can move smoothly between whole percents.
    let lastExact = -1;
    const report = (percent: number, exact: number = percent) => {
      if (Math.abs(exact - lastExact) >= 0.05) {
        lastExact = exact;
        try {
          window.dispatchEvent(new CustomEvent(MUSIC_PROGRESS_EVENT, { detail: exact }));
        } catch {
          // ignore
        }
      }
      if (percent === lastPercentRef.current) return;
      lastPercentRef.current = percent;
      onProgressChange?.(percent);
    };
    // YouTube sends changed fields only, so time and duration can arrive in
    // separate messages: remember both to compute progress from either.
    let knownTime = 0;
    let knownDuration = 0;
    // A rebuilt embed that resumes a playing song shows "buffering" until it
    // answers (the mini window's bar holds still instead of running ahead of a
    // video that has not started). The timer ends it if no answer ever comes.
    let resumeGap = Boolean(src) && resumingRef.current;
    resumingRef.current = false;
    let resumeGapTimer: number | undefined;
    setPlaybackError(null);
    setBuffering(resumeGap);
    if (!src) {
      report(0);
      return;
    }
    if (resumeGap) {
      resumeGapTimer = window.setTimeout(() => {
        if (!resumeGap) return;
        resumeGap = false;
        setBuffering(false);
      }, RESUME_GAP_MAX_MS);
    }
    if (!canControlEmbed()) {
      // The embed ignores commands from this page's origin (macOS / Linux
      // desktop builds): say so instead of showing buttons that do nothing.
      setNotice(
        "This window can't remote-control YouTube, so the player buttons won't respond. Use the controls on the video."
      );
    }
    let received = false;
    let tries = 0;
    const handshake = () => {
      frameRef.current?.contentWindow?.postMessage(YOUTUBE_LISTENING_HANDSHAKE, "*");
    };
    // Telemetry arrives from our own iframe, or — while the video lives in the
    // picture-in-picture window — relayed from that window's iframe.
    /** The song ended under a deferred loop-off: move on as if loop were never on. */
    const endDeferredLoop = () => {
      loopOffPendingRef.current = false;
      const now = Date.now();
      if (now - lastAutoNextRef.current <= 1500) return;
      lastAutoNextRef.current = now;
      void actionsRef.current.next();
    };
    const handleData = (t: YouTubePlayerTelemetry) => {
      received = true;
      // A native-loop embed may restart the song without reporting "ended":
      // a jump from the last seconds back to the start, not made by the user,
      // is the end of the song.
      if (
        t.currentTime !== undefined &&
        loopOffPendingRef.current &&
        !loopRef.current &&
        knownDuration > 0 &&
        knownTime >= knownDuration - 2.5 &&
        t.currentTime < 2 &&
        performance.now() - manualSeekAtRef.current > 2000
      ) {
        knownTime = t.currentTime;
        endDeferredLoop();
        return;
      }
      if (t.videoId) {
        liveVideoIdRef.current = t.videoId;
        // A bare playlist link names no song: its first report is the start.
        listStartIdRef.current ??= t.videoId;
      }
      if (resumeGap && (t.playerState !== undefined || t.currentTime !== undefined)) {
        resumeGap = false;
        window.clearTimeout(resumeGapTimer);
        setBuffering(false);
      }
      if (t.error !== undefined) {
        // The embed refused to play (e.g. embedding disabled by the owner).
        // Never leave the UI claiming playback that cannot happen.
        setPlaying(false);
        setBuffering(false);
        setPlaybackError(t.error);
        setNotice(describePlayerError(t.error));
        report(0);
        return;
      }
      if (t.currentTime !== undefined) {
        // Catch up the dropped fraction once.
        const target = resumeExactRef.current;
        if (target !== null) {
          resumeExactRef.current = null;
          const behind = target - t.currentTime;
          if (behind > 0.2 && behind < 1.5) {
            if (playingRef.current) {
              sendCommand("seekTo", [target, true]);
            } else {
              // Seeking a cued embed starts it, so: mute, seek, pause at once,
              // and give the sound back when the pause lands (or after a moment).
              sendCommand("mute");
              sendCommand("seekTo", [target, true]);
              sendCommand("pauseVideo");
              const restore = () => {
                restoreAfterPausedSeekRef.current = null;
                window.clearTimeout(restoreTimer);
                if (!mutedRef.current) sendCommand("unMute");
              };
              const restoreTimer = window.setTimeout(restore, PAUSED_SEEK_RESTORE_MS);
              restoreAfterPausedSeekRef.current = restore;
            }
          }
        }
        setCurrentTime(t.currentTime);
      }
      if (t.duration !== undefined) setDuration(t.duration);
      if (t.playerState !== undefined) setBuffering(t.playerState === 3);
      if (t.playerState === 1) setPlaying(true);
      else if (t.playerState === 2) {
        setPlaying(false);
        restoreAfterPausedSeekRef.current?.();
      } else if (t.playerState === 0) {
        setPlaying(false);
        report(100);
        if (loopRef.current) {
          sendCommand("seekTo", [0, true]);
          sendCommand("playVideo");
          setPlaying(true);
        } else if (loopOffPendingRef.current) {
          endDeferredLoop();
        } else if (trackRef.current && !trackRef.current.playlistId) {
          // Song finished: auto-advance exactly like the Next button (queue ->
          // related-song search). Native playlist embeds advance themselves,
          // so they must not additionally consume our queue here.
          const now = Date.now();
          if (now - lastAutoNextRef.current > 1500) {
            lastAutoNextRef.current = now;
            void actionsRef.current.next();
          }
        }
      }
      if (t.title) {
        const title = t.title;
        setTrack((prev) => (prev && prev.title !== title ? { ...prev, title } : prev));
        // Keep the Previous-button history snapshots in sync with the real
        // title so a Previous replay doesn't display "YouTube video".
        if (historyRef.current.length > 0) {
          historyRef.current = historyRef.current.map((h) =>
            h.videoId && h.videoId === trackRef.current?.videoId && h.title !== title
              ? { ...h, title }
              : h
          );
        }
      }
      if (t.currentTime !== undefined) knownTime = t.currentTime;
      if (t.duration !== undefined) knownDuration = t.duration;
      if ((t.currentTime !== undefined || t.duration !== undefined) && knownDuration > 0) {
        const exact = Math.max(0, Math.min(100, (knownTime / knownDuration) * 100));
        report(progressPercent(knownTime, knownDuration), exact);
      }
    };
    const onMessage = (e: MessageEvent) => {
      if (!isYouTubeEmbedOrigin(e.origin)) return;
      if (!frameRef.current || e.source !== frameRef.current.contentWindow) return;
      const t = parseYouTubePlayerMessage(e.data);
      if (!t) return;
      if (t.currentTime !== undefined) {
        mainClockRef.current = { time: t.currentTime, at: performance.now() };
      }
      // While the mini window plays, the parked docked embed only keeps time.
      if (pipActiveRef.current && !pipHandoffRef.current) return;
      handleData(t);
    };
    window.addEventListener("message", onMessage);
    let cancelled = false;
    let unlistenPip: (() => void) | undefined;
    void listenPip<string>(PIP_EVENTS.message, (data) => {
      if (!pipActiveRef.current) return;
      const t = parseYouTubePlayerMessage(data);
      if (!t) return;
      if (pipHandoffRef.current) {
        // The mini window's embed is still warming up, muted, while the docked
        // one plays on: it takes over once it really plays (or fails).
        if (t.playerState === 1 || t.error !== undefined) finishHandoff();
        if (t.error === undefined) return;
      }
      handleData(t);
    }).then((u) => {
      if (cancelled) u();
      else unlistenPip = u;
    });
    // The embed may not be listening yet at iframe load; retry briefly.
    const timer = window.setInterval(() => {
      if (received || ++tries > 20) {
        window.clearInterval(timer);
        return;
      }
      handshake();
    }, 500);
    return () => {
      cancelled = true;
      unlistenPip?.();
      window.removeEventListener("message", onMessage);
      window.clearInterval(timer);
      window.clearTimeout(resumeGapTimer);
      report(0);
    };
    // `pipActive`: re-arm the handshake when the video returns to this panel.
  }, [src, pipActive, onProgressChange, sendCommand, finishHandoff]);

  useCallPause({
    playing,
    pause: () => {
      sendCommand("pauseVideo");
      setPlaying(false);
    },
    resume: () => {
      // The player may have been reset (closed) during the call.
      if (!trackRef.current) return;
      sendCommand("playVideo");
      setPlaying(true);
    },
  });

  const togglePlay = () => {
    if (!src) return;
    if (playbackError !== null) {
      // Nothing is playing and a command cannot change that: say why (and make
      // sure the drawer showing the reason is open when this came from the footer).
      setNotice(describePlayerError(playbackError));
      if (!open) onRequestOpen?.();
      return;
    }
    sendCommand(playing ? "pauseVideo" : "playVideo");
    setPlaying((v) => !v);
  };

  /**
   * The song after the one playing, for a song from a list. Used only while
   * loop is on: the embed then holds this one song (`loop=1&playlist=<id>`),
   * not the list, so YouTube cannot say what comes next.
   */
  const loopListRef = useRef<{ id: string; items: YouTubeVideoResult[] } | null>(null);
  const nextInList = async (cur: MusicTrack): Promise<MusicTrack | null> => {
    const listId = cur.playlistId;
    if (!listId) return null;
    const liveId = liveVideoIdRef.current ?? cur.videoId ?? null;
    const mix = isMixPlaylist(listId);
    type Item = { title: string; videoId?: string | null };
    /** The song after `liveId` in `items`; undefined when that is unknown. */
    const pick = (items: Item[], wrap: boolean): Item | undefined => {
      const at = items.findIndex((i) => i.videoId === liveId);
      // Not in what was loaded: guessing would jump back to the list's start.
      if (at < 0) return undefined;
      // Past the last song, loop carries on from the top of the list.
      return items[at + 1] ?? (wrap ? items[0] : undefined);
    };
    let items: Item[] = playlistIdRef.current === listId ? playlistItemsRef.current : [];
    if (items.length === 0 && loopListRef.current?.id === listId) {
      items = loopListRef.current.items;
    }
    // A mix is endless: at the end of what was loaded, first look again from
    // the live song before wrapping round.
    let after = pick(items, !mix);
    if (!after) {
      // A mix is built around the song it plays, so ask for the songs around
      // the live one (YouTube Music links are mixes: `list=RDAMVM…`).
      const fetched = await fetchPlaylistVideos(listId, 200, mix ? liveId : null);
      if (fetched.length > 0) loopListRef.current = { id: listId, items: fetched };
      after = pick(fetched, true);
    }
    if (!after?.videoId || after.videoId === liveId) return null;
    return {
      ...cur,
      videoId: after.videoId,
      title: after.title,
      query: after.title,
      thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(after.videoId)}/mqdefault.jpg`,
    };
  };

  /** Next button / auto-advance: one at a time, showing when it takes a while. */
  const next = async () => {
    if (nextBusyRef.current) return;
    nextBusyRef.current = true;
    const busyTimer = window.setTimeout(() => setAdvancing(true), NEXT_BUSY_DELAY_MS);
    try {
      await advance();
    } finally {
      window.clearTimeout(busyTimer);
      nextBusyRef.current = false;
      setAdvancing(false);
    }
  };

  const advance = async () => {
    // After Previous, Next first returns to the songs stepped back from.
    const forward = forwardRef.current.pop();
    if (forward) {
      pushHistory(false);
      setTrack(forward);
      setPlaying(true);
      setCurrentTime(0);
      setDuration(0);
      setNotice(null);
      return;
    }
    // Native playlist embeds own the Next action: let YouTube advance within
    // the list instead of consuming the suggestion queue.
    if (track?.playlistId && !nativeLoopRef.current) {
      sendCommand("nextVideo");
      setPlaying(true);
      return;
    }
    // Loop is on for a song from a list. The embed is a one-song loop, where
    // `nextVideo` just restarts the same song, so move to the list's next song
    // ourselves. It keeps the list (turning loop off resumes the list from
    // there) and keeps looping, now on the new song.
    if (track?.playlistId) {
      const cur = track;
      const following = await nextInList(cur);
      // The user may have picked another song while the list loaded.
      // (Compared by ids: a title update replaces the track object.)
      const now = trackRef.current;
      if (now?.videoId !== cur.videoId || now?.playlistId !== cur.playlistId) return;
      if (following) {
        pushHistory();
        setTrack(following);
        setPlaying(true);
        setCurrentTime(0);
        setDuration(0);
        return;
      }
      // List unavailable: fall through to songs related to this one. The
      // queue is skipped: it is not refilled while a list plays, so it still
      // holds suggestions for whatever played before the list.
    }
    if (!track?.playlistId && queueRef.current.length > 0) {
      pushHistory();
      const [nextItem, ...remaining] = queueRef.current;
      setTrack(nextItem);
      setQueue(remaining);
      setPlaying(true);
      setCurrentTime(0);
      return;
    }
    if (!src) return;
    if (hasNextItem(track) && !nativeLoopRef.current) {
      sendCommand("nextVideo");
      setPlaying(true);
      return;
    }
    // No more queued songs: search for next songs related to the current track
    const searchSeed = relatedSearchSeed(track);
    if (searchSeed) {
      try {
        const results = await searchYouTubeVideos(searchSeed, 6);
        // The user may have picked another song while this search ran.
        if (trackRef.current?.videoId !== track?.videoId) return;
        const filtered = results.filter((r) => r.videoId !== track?.videoId);
        if (filtered.length > 0) {
          pushHistory();
          const [nextItem, ...remaining] = filtered.map((r) => ({
            title: r.title,
            videoId: r.videoId,
            playlistId: null,
            query: r.title,
          }));
          setTrack(nextItem);
          setQueue(remaining);
          setPlaying(true);
          setCurrentTime(0);
          return;
        }
      } catch {
        // ignore
      }
    }
    // Loop was switched off on this native-loop embed and nothing comes next:
    // a fresh embed without loop, so the song does not keep repeating.
    if (nativeLoopRef.current && !loopRef.current) {
      rebuildStartRef.current = 0;
      setEmbedReloadNonce((n) => n + 1);
      setPlaying(true);
      setCurrentTime(0);
      return;
    }
    // Fallback: replay current video from start
    replayCurrent();
  };

  // Keep the suggestion queue filled for the current song. For a pasted link or
  // a preset the seed only exists once YouTube reports the real title, so this
  // runs when that arrives (and again when auto-advance empties the queue).
  // `cancelled` and the videoId check drop the result of a search that was
  // overtaken by another song.
  const relatedSeed = relatedSearchSeed(track);
  const currentVideoId = track?.videoId ?? null;
  const hasPlaylist = Boolean(track?.playlistId);
  const queueEmpty = queue.length === 0;
  useEffect(() => {
    if (!relatedSeed || hasPlaylist || !currentVideoId || !queueEmpty) return;
    let cancelled = false;
    searchYouTubeVideos(relatedSeed, 6)
      .then((results) => {
        if (cancelled || trackRef.current?.videoId !== currentVideoId) return;
        if (queueRef.current.length > 0) return;
        const fresh = results.filter((r) => r.videoId !== currentVideoId);
        if (fresh.length === 0) return;
        setQueue(
          fresh.map((r) => ({
            title: r.title,
            videoId: r.videoId,
            playlistId: null,
            query: r.title,
            thumbnail: `https://i.ytimg.com/vi/${encodeURIComponent(r.videoId)}/mqdefault.jpg`,
          }))
        );
      })
      .catch(() => {
        // Suggestions are best-effort; Next falls back to its own search.
      });
    return () => {
      cancelled = true;
    };
    // Depends on whether the queue is EMPTY, not on its contents: refetching on
    // every edit would search again after each song the user skips or removes.
  }, [relatedSeed, currentVideoId, hasPlaylist, queueEmpty]);

  /** Previous button, like every music player:
   *  1. more than a few seconds into the song: restart it;
   *  2. a list playing in the embed, past its first song: YouTube steps back;
   *  3. otherwise the last song played (history); the song being left is
   *     remembered so Next returns to it (like a browser's Forward);
   *  4. nothing earlier: restart the song. */
  const previous = () => {
    const cur = trackRef.current;
    if (!cur) return;
    if (currentTimeRef.current > PREVIOUS_RESTART_SECONDS) {
      replayCurrent();
      return;
    }
    const liveId = liveVideoIdRef.current;
    const listStart = listStartIdRef.current;
    if (cur.playlistId && !nativeLoopRef.current && liveId && listStart && liveId !== listStart) {
      sendCommand("previousVideo");
      setPlaying(true);
      return;
    }
    const prevTrack = historyRef.current.pop();
    if (!prevTrack) {
      replayCurrent();
      return;
    }
    const leaving = currentAtLive();
    if (leaving?.videoId) forwardRef.current = [...forwardRef.current.slice(-49), leaving];
    setTrack(prevTrack);
    setPlaying(true);
    setCurrentTime(0);
    setDuration(0);
    setNotice(null);
  };

  // Playlist drawer browsing is session-scoped: items stay visible while the
  // drawer is open (even if a song from the list takes over playback as a
  // standalone video), and reset when the drawer closes via closeDrawer.
  const playlistIdRef = useRef<string | null>(null);
  const playlistItemsRef = useRef<MusicTrack[]>(playlistItems);

  const loadPlaylistItems = async (playlistId: string, force = false) => {
    if (!force && playlistIdRef.current === playlistId && playlistItemsRef.current.length > 0) {
      return;
    }
    setPlaylistLoading(true);
    try {
      const results = await fetchPlaylistVideos(playlistId, 200);
      const items: MusicTrack[] = results.map((r) => ({
        title: r.title,
        videoId: r.videoId,
        playlistId: null,
        query: r.title,
        thumbnail: r.videoId
          ? `https://i.ytimg.com/vi/${encodeURIComponent(r.videoId)}/mqdefault.jpg`
          : null,
      }));
      playlistIdRef.current = playlistId;
      playlistItemsRef.current = items;
      setPlaylistItems(items);
      setPlaylistVisible(PLAYLIST_PAGE_SIZE);
    } catch {
      playlistIdRef.current = playlistId;
      playlistItemsRef.current = [];
      setPlaylistItems([]);
    } finally {
      setPlaylistLoading(false);
    }
  };

  // Closing the drawer always returns it to a clean queue-session state.
  const closeDrawer = () => {
    setDrawerOpen(false);
    setShowNextList(false);
    setDrawerMode("queue");
    setPlaylistItems([]);
    setPlaylistVisible(PLAYLIST_PAGE_SIZE);
    playlistIdRef.current = null;
    playlistItemsRef.current = [];
  };

  /** Plays a fetched playlist item as a standalone video (predictable, and
   * it cannot restart the whole playlist like `listType=playlist` would). */
  const playPlaylistItem = (item: MusicTrack) => {
    if (item.videoId && item.videoId === track?.videoId) {
      replayCurrent();
      return;
    }
    pushHistory();
    setTrack(item);
    setPlaying(true);
    setCurrentTime(0);
    setNotice(null);
  };

  /** Pagination for the suggestions queue: fetches a wider related-videos
   * page for the current song and appends only the not-yet-queued ones. */
  const loadMoreSuggestions = async () => {
    if (suggestLoading) return;
    const seed = relatedSearchSeed(track);
    if (!seed) return;
    setSuggestLoading(true);
    try {
      const results = await searchYouTubeVideos(seed, 20);
      if (trackRef.current?.videoId !== track?.videoId) return;
      const known = new Set<string>([track?.videoId ?? ""]);
      for (const item of queueRef.current) {
        if (item.videoId) known.add(item.videoId);
      }
      const fresh = results
        .filter((r) => !known.has(r.videoId))
        .map((r) => ({
          title: r.title,
          videoId: r.videoId,
          playlistId: null,
          query: r.title,
          thumbnail: r.videoId
            ? `https://i.ytimg.com/vi/${encodeURIComponent(r.videoId)}/mqdefault.jpg`
            : null,
        }));
      if (fresh.length > 0) {
        setQueue((prev) => [...prev, ...fresh]);
      } else {
        setNotice("No more suggestions available for this song.");
      }
    } catch {
      setNotice("Could not load more suggestions.");
    } finally {
      setSuggestLoading(false);
    }
  };

  const replayCurrent = () => {
    if (!src) return;
    if (playbackError !== null) {
      // The embed refused this video: replaying cannot work, and claiming
      // "playing" would leave the button showing Pause for silence.
      setNotice(describePlayerError(playbackError));
      if (!open) onRequestOpen?.();
      return;
    }
    manualSeekAtRef.current = performance.now();
    sendCommand("seekTo", [0, true]);
    sendCommand("playVideo");
    setPlaying(true);
    setCurrentTime(0);
  };

  const playQueueIndex = (index: number) => {
    if (index < 0 || index >= queue.length) return;
    const selected = queue[index];
    // The currently playing song lives in the list too: clicking it simply
    // restarts playback instead of lifting it out of the queue.
    if (selected.videoId && selected.videoId === track?.videoId) {
      replayCurrent();
      return;
    }
    const remaining = queue.filter((_, i) => i !== index);
    pushHistory();
    setTrack(selected);
    setQueue(remaining);
    setPlaying(true);
    setCurrentTime(0);
    closeDrawer();
  };

  const toggleLoop = () => {
    const next = !loop;
    setLoop(next);
    // Switching loop OFF on an embed that carries native loop needs a
    // position-preserving rebuild; everything else is command/event driven
    // and never touches the iframe.
    // Switching loop ON for a song that sits inside a list (YouTube Music
    // links carry `list=`) also rebuilds: the list embed would advance to the
    // next song instead of ever reporting "ended", so the single-video embed
    // with native loop takes over from the current position.
    const leavesList = next && Boolean(track?.videoId && track?.playlistId);
    if (!next && nativeLoopRef.current) {
      // Rebuilding now would cut the sound mid-song: let the song finish, then
      // move on (see `endDeferredLoop`).
      loopOffPendingRef.current = true;
      return;
    }
    if (next && loopOffPendingRef.current) {
      // Back on before the song ended: the embed still loops natively.
      loopOffPendingRef.current = false;
      return;
    }
    if (leavesList) {
      nativeLoopRef.current = next;
      rebuildStartRef.current = Math.max(0, currentTime);
      setEmbedReloadNonce((n) => n + 1);
      // Fetch the list now so Next inside the loop does not wait for it.
      const listId = track?.playlistId;
      if (listId && loopListRef.current?.id !== listId && playlistIdRef.current !== listId) {
        const seed = isMixPlaylist(listId) ? (liveVideoIdRef.current ?? track?.videoId) : null;
        void fetchPlaylistVideos(listId, 200, seed)
          .then((items) => {
            if (items.length > 0 && loopListRef.current?.id !== listId) {
              loopListRef.current = { id: listId, items };
            }
          })
          .catch(() => {
            // Next fetches it itself.
          });
      }
    }
  };

  /** Whether the current track is in the favorites list (drives the heart). */
  const isCurrentFavorite = Boolean(
    track && (track.videoId || track.playlistId) && isFavoriteTrack(track, favorites)
  );

  const toggleFavorite = () => {
    if (!track || (!track.videoId && !track.playlistId)) return;
    setFavorites((prev) => {
      const next = toggleFavoriteTrack(track, prev);
      saveFavorites(next);
      return next;
    });
  };

  /** Play a favorite as the current track (same path as queue items). */
  const playFavorite = (item: MusicTrack, index: number) => {
    const selected = favorites[index];
    if (!selected || (selected.videoId && selected.videoId === track?.videoId)) {
      replayCurrent();
      return;
    }
    pushHistory();
    setTrack(item);
    setPlaying(true);
    setCurrentTime(0);
    setDuration(0);
    setNotice(null);
  };

  /** Remove one favorite (heart in its row). */
  const removeFavorite = (index: number) => {
    setFavorites((prev) => {
      const next = prev.filter((_, i) => i !== index);
      saveFavorites(next);
      return next;
    });
  };

  const toggleNextList = async () => {
    if (!drawerOpen || drawerMode !== "queue") {
      setDrawerMode("queue");
      setDrawerOpen(true);
      setShowNextList(true);
      if (track?.playlistId) {
        // Real playlist: show its actual ordered song list (paginated).
        void loadPlaylistItems(track.playlistId);
      } else if (queue.length === 0 && track) {
        // Non-playlist: seed the suggestions queue from the song context.
        const seed = relatedSearchSeed(track);
        if (seed) {
          try {
            const results = await searchYouTubeVideos(seed, 8);
            if (trackRef.current?.videoId !== track.videoId) return;
            const filtered = results.filter((r) => r.videoId !== track.videoId);
            if (filtered.length > 0) {
              setQueue(
                filtered.map((r) => ({
                  title: r.title,
                  videoId: r.videoId,
                  playlistId: null,
                  query: r.title,
                  thumbnail: r.videoId
                    ? `https://i.ytimg.com/vi/${encodeURIComponent(r.videoId)}/mqdefault.jpg`
                    : null,
                }))
              );
            }
          } catch {
            // ignore
          }
        }
      }
    } else {
      closeDrawer();
    }
  };

  const seekToPercent = (pct: number) => {
    if (!src || duration <= 0 || !Number.isFinite(pct)) return;
    const targetSec = (Math.max(0, Math.min(100, pct)) / 100) * duration;
    manualSeekAtRef.current = performance.now();
    setCurrentTime(targetSec);
    sendCommand("seekTo", [targetSec, true]);
  };

  const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
    seekToPercent(Number(e.target.value));
  };

  const handleVolumeChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Math.max(0, Math.min(100, Number(e.target.value)));
    setVolume(val);
    try {
      localStorage.setItem("kai_music_volume", String(val));
    } catch {
      // Storage unavailable or full: the setting just is not remembered.
    }
    if (val === 0) {
      setMuted(true);
      onMutedChange?.(true);
      sendCommand("mute");
    } else {
      if (muted) {
        setMuted(false);
        onMutedChange?.(false);
        sendCommand("unMute");
      }
      sendCommand("setVolume", [val]);
    }
  };

  const formatTime = (sec: number): string => {
    if (!Number.isFinite(sec) || sec <= 0) return "0:00";
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${s < 10 ? "0" : ""}${s}`;
  };

  const toggleMute = () => {
    const nextMuted = !muted;
    setMuted(nextMuted);
    onMutedChange?.(nextMuted);
    sendCommand(nextMuted ? "mute" : "unMute");
    if (!nextMuted && volume > 0) {
      sendCommand("setVolume", [volume]);
    }
  };

  // Footer + global shortcuts drive the panel via window events so the
  // footer works while the drawer is closed (panel stays mounted).
  const actionsRef = useRef({ togglePlay, next, previous, toggleMute, toggleLoop, seekToPercent });
  actionsRef.current = { togglePlay, next, previous, toggleMute, toggleLoop, seekToPercent };
  useEffect(() => {
    const onTogglePlay = () => actionsRef.current.togglePlay();
    const onNext = () => {
      void actionsRef.current.next();
    };
    const onPrevious = () => actionsRef.current.previous();
    const onMute = () => actionsRef.current.toggleMute();
    const onLoop = () => actionsRef.current.toggleLoop();
    window.addEventListener("kai-music-toggle-play", onTogglePlay);
    window.addEventListener("kai-music-next", onNext);
    window.addEventListener("kai-music-previous", onPrevious);
    window.addEventListener("kai-music-mute", onMute);
    window.addEventListener("kai-music-toggle-loop", onLoop);
    return () => {
      window.removeEventListener("kai-music-toggle-play", onTogglePlay);
      window.removeEventListener("kai-music-next", onNext);
      window.removeEventListener("kai-music-previous", onPrevious);
      window.removeEventListener("kai-music-mute", onMute);
      window.removeEventListener("kai-music-toggle-loop", onLoop);
    };
  }, []);

  const [dimPercent, setDimPercent] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("kai_music_dim_percent");
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (Number.isFinite(parsed) && parsed >= 15 && parsed <= 100) return parsed;
      }
    } catch {
      // Storage unavailable (private mode, blocked): fall back to the default below.
    }
    return 40;
  });

  const [isDimmed, setIsDimmed] = useState<boolean>(() => {
    try {
      return localStorage.getItem("kai_music_dimmed") === "true";
    } catch {
      return false;
    }
  });

  // ——— Picture-in-picture (detached always-on-top window) ———
  // While it is open the window hosts the iframe and this panel stays the
  // brain: it pushes what to show, and runs every button press through the
  // same actions as the docked controls (see services/musicPip.ts).
  const pipState: PipState = {
    src: pipSrc,
    title: track?.title ?? null,
    playing,
    buffering: buffering || advancing,
    // Silent until it takes over from the docked embed (see `finishHandoff`).
    muted: muted || pipHandoff,
    volume,
    currentTime,
    duration,
    opacity: pipOpacity(isDimmed, dimPercent),
  };
  const pipStateRef = useRef(pipState);
  pipStateRef.current = pipState;
  const onRequestOpenRef = useRef(onRequestOpen);
  onRequestOpenRef.current = onRequestOpen;

  /** The window is gone (however it closed): take the video back where it was. */
  const handlePipClosed = useCallback(() => {
    if (!pipActiveRef.current) return;
    const wasHandoff = pipHandoffRef.current;
    cancelHandoff();
    pipActiveRef.current = false;
    const frame = frameRef.current?.contentWindow;
    const kept = keptMainSrcRef.current;
    const sameVideo =
      (liveVideoIdRef.current ?? trackRef.current?.videoId ?? null) === keptVideoIdRef.current;
    if (frame && kept !== null && kept === srcRef.current && sameVideo) {
      // The parked docked embed is still on this song: no reload, just catch
      // it up. (Mid-handoff it never stopped playing.)
      if (!wasHandoff) {
        const post = (func: YouTubeCommand, args: unknown = "") =>
          frame.postMessage(youtubeCommand(func, args), "*");
        post("seekTo", [Math.max(0, currentTimeRef.current), true]);
        post("setVolume", [volumeRef.current]);
        post(mutedRef.current ? "mute" : "unMute");
        post(playingRef.current ? "playVideo" : "pauseVideo");
      }
    } else if (trackRef.current) {
      // The song changed while it was out: rebuild the docked embed at the spot.
      rebuildStartRef.current = Math.max(0, currentTimeRef.current);
      setEmbedReloadNonce((n) => n + 1);
    }
    keptMainSrcRef.current = null;
    setKeptMainSrc(null);
    setPipSrc(null);
    setPipActive(false);
  }, [cancelHandoff]);

  // A new song (or a loop rebuild) while the mini window is open plays there;
  // the parked docked embed, still on the old song, is dropped with it.
  useEffect(() => {
    if (!pipActiveRef.current) return;
    cancelHandoff();
    setPipSrc(src);
  }, [src, cancelHandoff]);

  useEffect(() => () => window.clearTimeout(handoffTimerRef.current), []);

  useEffect(() => {
    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const keep = (p: Promise<() => void>) => {
      void p.then((u) => {
        if (cancelled) u();
        else unlisteners.push(u);
      });
    };
    keep(listenPip(PIP_EVENTS.closed, handlePipClosed));
    keep(
      listenPip(PIP_EVENTS.ready, () => {
        if (pipActiveRef.current) void emitPip(PIP_EVENTS.state, pipStateRef.current);
      })
    );
    keep(
      listenPip<PipAction>(PIP_EVENTS.action, (action) => {
        if (!pipActiveRef.current || !action) return;
        const a = actionsRef.current;
        switch (action.name) {
          case "toggle-play":
            a.togglePlay();
            break;
          case "next":
            void a.next();
            break;
          case "previous":
            a.previous();
            break;
          case "mute":
            a.toggleMute();
            break;
          case "seek":
            a.seekToPercent(action.value);
            break;
          case "restore":
            void closeMusicPip(true).then(handlePipClosed);
            onRequestOpenRef.current?.();
            break;
        }
      })
    );
    // A window left over from before a reload has no panel to talk to.
    void closeMusicPip(false);
    return () => {
      cancelled = true;
      unlisteners.forEach((u) => u());
      // The player was turned off in Settings: its mini window goes with it.
      if (pipActiveRef.current) void closeMusicPip(false);
    };
  }, [handlePipClosed]);

  // Keep the window's display in step with the player.
  useEffect(() => {
    if (!pipActive) return;
    void emitPip(PIP_EVENTS.state, pipState);
    // `pipState` is rebuilt every render from exactly these values.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    pipActive,
    pipSrc,
    pipHandoff,
    track?.title,
    playing,
    buffering,
    advancing,
    muted,
    volume,
    currentTime,
    duration,
    pipState.opacity,
  ]);

  const enterPip = async () => {
    if (!track || !src || !isTauriAvailable() || pipActiveRef.current) return;
    const position = Math.max(0, currentTimeRef.current);
    // The song the embed is on NOW (a YouTube Music link or playlist may have
    // moved past its first song), at the exact spot.
    const embedTrack = liveTrack() ?? track;
    // Parking needs an embed that obeys pause; one that ignores commands
    // (macOS / Linux) is dropped instead, or it would keep playing hidden.
    const park = canControlEmbed();
    const handoff = park && playingRef.current && playbackError === null;
    keptMainSrcRef.current = park ? src : null;
    keptVideoIdRef.current = embedTrack.videoId ?? null;
    setKeptMainSrc(keptMainSrcRef.current);
    if (handoff) {
      // Keep playing here while the mini window's embed loads muted.
      pipHandoffRef.current = true;
      setPipHandoff(true);
      window.clearTimeout(handoffTimerRef.current);
      handoffTimerRef.current = window.setTimeout(finishHandoff, PIP_HANDOFF_MAX_MS);
      setPipSrc(embedSrcForTrack(embedTrack, true, loopRef.current, position, true));
    } else {
      frameRef.current?.contentWindow?.postMessage(youtubeCommand("pauseVideo"), "*");
      resumeExactRef.current = position > 0 && position % 1 !== 0 ? position : null;
      resumingRef.current = position > 0 && playingRef.current;
      setPipSrc(
        embedSrcForTrack(
          embedTrack,
          mutedRef.current,
          loopRef.current,
          position,
          playingRef.current
        )
      );
    }
    pipActiveRef.current = true;
    setPipActive(true);
    if (!(await openMusicPip())) {
      const wasHandoff = pipHandoffRef.current;
      cancelHandoff();
      pipActiveRef.current = false;
      keptMainSrcRef.current = null;
      setKeptMainSrc(null);
      setPipSrc(null);
      setPipActive(false);
      if (!wasHandoff && park && playingRef.current) {
        frameRef.current?.contentWindow?.postMessage(youtubeCommand("playVideo"), "*");
      } else if (!park) {
        rebuildStartRef.current = position;
        setEmbedReloadNonce((n) => n + 1);
      }
      setNotice("Could not open the picture-in-picture window.");
    }
  };

  const exitPip = async () => {
    await closeMusicPip(false);
    handlePipClosed();
  };

  const togglePip = () => {
    void (pipActive ? exitPip() : enterPip());
  };

  /** Opens the song that is playing now (not a list's first song) on YouTube. */
  const openOnYouTube = () => {
    const t = liveTrack();
    if (t) void openExternalUrl(watchUrlForTrack(t));
  };

  // Panel-scoped keys: Space play / pause, N next, P previous, M mute, L loop,
  // Esc closes the drawer. Only plain keys, never while typing in the search
  // box, and Space is left to a focused button so it doesn't toggle twice.
  const onPanelKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey || e.nativeEvent.isComposing) return;
    if (isTypingTarget(e.target)) return;
    switch (e.key) {
      case " ":
        if ((e.target as HTMLElement).closest("button")) return;
        togglePlay();
        break;
      case "n":
      case "N":
        void next();
        break;
      case "p":
      case "P":
        previous();
        break;
      case "l":
      case "L":
        toggleLoop();
        break;
      case "m":
      case "M":
        toggleMute();
        break;
      case "o":
      case "O":
        openOnYouTube();
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  const [isExpanded, setIsExpanded] = useState(() => {
    try {
      return localStorage.getItem("kai_music_expanded") === "true";
    } catch {
      return false;
    }
  });

  const DEFAULT_PANEL_WIDTH = 360;
  const DEFAULT_PANEL_HEIGHT = 540;
  const MIN_PANEL_WIDTH = 300;
  // Tall enough for the wrapped controls row (transport, then volume) at the minimum width.
  const MIN_PANEL_HEIGHT = 360;
  // The smallest height earlier versions let you save; a saved one below the new minimum is raised, not discarded.
  const LEGACY_MIN_PANEL_HEIGHT = 320;

  const [showDimPopover, setShowDimPopover] = useState(false);
  // Wraps the trigger button AND the popover: a press on the trigger must not
  // count as an "outside" press, or mousedown closes the popover and the click
  // that follows reopens it, so the button could never close its own popover.
  const dimGroupRef = useRef<HTMLDivElement | null>(null);
  // The popover is portalled to <body> so it stays fully opaque while the
  // panel behind it previews the dim level live (a child can never be more
  // opaque than its parent). It is placed under the trigger button.
  const dimPopoverRef = useRef<HTMLDivElement | null>(null);
  const [dimPopoverPos, setDimPopoverPos] = useState<{ left: number; top: number; arrow: number }>({
    left: 0,
    top: 0,
    arrow: 109,
  });

  const enableDim = (percent?: number) => {
    if (typeof percent === "number") {
      const clamped = Math.max(15, Math.min(100, percent));
      setDimPercent(clamped);
      try {
        localStorage.setItem("kai_music_dim_percent", String(clamped));
      } catch {
        // Storage unavailable or full: the setting just is not remembered.
      }
    }
    setIsDimmed(true);
    try {
      localStorage.setItem("kai_music_dimmed", "true");
    } catch {
      // Storage unavailable or full: the setting just is not remembered.
    }
  };

  const disableDim = () => {
    setIsDimmed(false);
    try {
      localStorage.setItem("kai_music_dimmed", "false");
    } catch {
      // Storage unavailable or full: the setting just is not remembered.
    }
  };

  const handleDimPercentChange = (val: number) => {
    enableDim(val);
  };

  useEffect(() => {
    if (!showDimPopover) return;
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (dimGroupRef.current?.contains(target) || dimPopoverRef.current?.contains(target)) return;
      setShowDimPopover(false);
    };
    window.addEventListener("mousedown", handleOutsideClick);
    return () => window.removeEventListener("mousedown", handleOutsideClick);
  }, [showDimPopover]);

  // Escape has ONE owner so a single press undoes exactly one layer, innermost
  // first: the dim popover, then the queue/search drawer, then the player. It
  // used to close the popover or drawer AND the whole player in the same press
  // (three independent handlers). A pinned player stays open on Escape so other
  // dialogs (Settings, Git...) can consume it; its X button closes it.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // A dialog (Settings, Git...) in front owns Escape; leave it to that one.
      if (e.key !== "Escape" || e.defaultPrevented || hasOpenModal()) return;
      if (showDimPopover) {
        setShowDimPopover(false);
      } else if (drawerOpen) {
        closeDrawer();
      } else if (!isPinned) {
        onClose();
      } else {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
    };
    // Capture phase: the terminal stops Escape bubbling, so a bubble listener
    // never saw it while the terminal had focus.
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // closeDrawer only resets state through setters and refs.
  }, [open, isPinned, onClose, showDimPopover, drawerOpen]);

  const drawerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  useDraggableDialog(panelRef, "kai.music.placement", open, PANEL_DRAG);

  useEffect(() => {
    if (!drawerOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest("button[aria-label='Next playing list']")) {
        return;
      }
      if (drawerRef.current && !drawerRef.current.contains(e.target as Node)) {
        closeDrawer();
      }
    };
    window.addEventListener("mousedown", handleOutsideClick);
    return () => {
      window.removeEventListener("mousedown", handleOutsideClick);
    };
  }, [drawerOpen]);

  const [panelWidth, setPanelWidth] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("kai_music_panel_width");
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (Number.isFinite(parsed) && parsed >= MIN_PANEL_WIDTH) return parsed;
      }
    } catch {
      // Storage unavailable (private mode, blocked): fall back to the default below.
    }
    return isExpanded ? 520 : DEFAULT_PANEL_WIDTH;
  });

  const [panelHeight, setPanelHeight] = useState<number>(() => {
    try {
      const saved = localStorage.getItem("kai_music_panel_height");
      if (saved) {
        const parsed = parseInt(saved, 10);
        if (Number.isFinite(parsed) && parsed >= LEGACY_MIN_PANEL_HEIGHT) {
          return Math.max(MIN_PANEL_HEIGHT, parsed);
        }
      }
    } catch {
      // Storage unavailable (private mode, blocked): fall back to the default below.
    }
    return DEFAULT_PANEL_HEIGHT;
  });

  // Keep the portalled popover under its button (the panel can be resized or
  // the window changed while it is open).
  useLayoutEffect(() => {
    if (!showDimPopover) return;
    const POPOVER_WIDTH = 236;
    const place = () => {
      const button = dimGroupRef.current?.getBoundingClientRect();
      if (!button) return;
      const center = button.left + button.width / 2;
      const left = Math.max(8, Math.min(window.innerWidth - POPOVER_WIDTH - 8, center - 113));
      setDimPopoverPos({ left, top: button.bottom + 8, arrow: center - left - 4.5 });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [showDimPopover, panelWidth, panelHeight]);

  const EXPANDED_PANEL_WIDTH = 520;
  const EXPANDED_PANEL_HEIGHT = 680;

  const handleToggleExpand = () => {
    if (isExpanded || panelWidth >= 460) {
      setPanelWidth(DEFAULT_PANEL_WIDTH);
      setPanelHeight(DEFAULT_PANEL_HEIGHT);
      setIsExpanded(false);
      panelDimensionsRef.current = { width: DEFAULT_PANEL_WIDTH, height: DEFAULT_PANEL_HEIGHT };
      try {
        localStorage.setItem("kai_music_panel_width", String(DEFAULT_PANEL_WIDTH));
        localStorage.setItem("kai_music_panel_height", String(DEFAULT_PANEL_HEIGHT));
        localStorage.setItem("kai_music_expanded", "false");
      } catch {
        // Storage unavailable or full: the setting just is not remembered.
      }
    } else {
      setPanelWidth(EXPANDED_PANEL_WIDTH);
      setPanelHeight(EXPANDED_PANEL_HEIGHT);
      setIsExpanded(true);
      panelDimensionsRef.current = { width: EXPANDED_PANEL_WIDTH, height: EXPANDED_PANEL_HEIGHT };
      try {
        localStorage.setItem("kai_music_panel_width", String(EXPANDED_PANEL_WIDTH));
        localStorage.setItem("kai_music_panel_height", String(EXPANDED_PANEL_HEIGHT));
        localStorage.setItem("kai_music_expanded", "true");
      } catch {
        // Storage unavailable or full: the setting just is not remembered.
      }
    }
  };

  const [activeResizeEdge, setActiveResizeEdge] = useState<"left" | "top" | "corner" | null>(null);

  const panelDimensionsRef = useRef({ width: panelWidth, height: panelHeight });
  panelDimensionsRef.current = { width: panelWidth, height: panelHeight };

  const resizingRef = useRef<{
    edge: "left" | "top" | "corner";
    startX: number;
    startY: number;
    startWidth: number;
    startHeight: number;
  } | null>(null);

  const onResizeStart = (edge: "left" | "top" | "corner") => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startY = e.clientY;
    const startWidth = panelDimensionsRef.current.width;
    const startHeight = panelDimensionsRef.current.height;
    const targetEl = e.currentTarget as HTMLElement | null;
    resizingRef.current = { edge, startX, startY, startWidth, startHeight };
    setActiveResizeEdge(edge);

    if (targetEl && typeof targetEl.setPointerCapture === "function") {
      try {
        targetEl.setPointerCapture(e.pointerId);
      } catch {
        // Capture is a nicety: the drag still works through the window listeners.
      }
    }

    const handleMove = (ev: PointerEvent) => {
      const current = resizingRef.current;
      if (!current) return;
      ev.preventDefault();

      if (current.edge === "left" || current.edge === "corner") {
        const deltaX = current.startX - ev.clientX;
        const maxW = Math.min(840, typeof window !== "undefined" ? window.innerWidth - 20 : 800);
        const newWidth = Math.max(MIN_PANEL_WIDTH, Math.min(maxW, current.startWidth + deltaX));
        setPanelWidth(newWidth);
        setIsExpanded(newWidth >= 460);
        panelDimensionsRef.current.width = newWidth;
      }

      if (current.edge === "top" || current.edge === "corner") {
        const deltaY = current.startY - ev.clientY;
        const maxH = Math.min(960, typeof window !== "undefined" ? window.innerHeight - 46 : 800);
        const newHeight = Math.max(MIN_PANEL_HEIGHT, Math.min(maxH, current.startHeight + deltaY));
        setPanelHeight(newHeight);
        panelDimensionsRef.current.height = newHeight;
      }
    };

    const handleUp = (ev: PointerEvent) => {
      resizingRef.current = null;
      setActiveResizeEdge(null);
      if (targetEl && typeof targetEl.releasePointerCapture === "function") {
        try {
          targetEl.releasePointerCapture(ev.pointerId);
        } catch {
          // Nothing is held (already released, or never captured): nothing to undo.
        }
      }
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", handleUp);
      window.removeEventListener("pointercancel", handleUp);
      try {
        localStorage.setItem("kai_music_panel_width", String(panelDimensionsRef.current.width));
        localStorage.setItem("kai_music_panel_height", String(panelDimensionsRef.current.height));
        localStorage.setItem("kai_music_expanded", String(panelDimensionsRef.current.width >= 460));
      } catch {
        // Storage unavailable or full: the setting just is not remembered.
      }
    };

    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", handleUp);
    window.addEventListener("pointercancel", handleUp);
  };

  const [searching, setSearching] = useState(false);

  const handleFullCloseAndReset = () => {
    sendCommand("pauseVideo");
    if (pipActiveRef.current) {
      void closeMusicPip(false);
      cancelHandoff();
      pipActiveRef.current = false;
      rebuildStartRef.current = 0;
      keptMainSrcRef.current = null;
      setKeptMainSrc(null);
      setPipSrc(null);
      setPipActive(false);
    }
    setTrack(null);
    setQueue([]);
    setSearchResults([]);
    setDrawerOpen(false);
    setShowNextList(false);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setNotice(null);
    setQuery("");
    onTrackChange?.(null, false);
    onProgressChange?.(0);
    onClose();
  };

  const handleMinimize = () => {
    setIsPinned(false);
    try {
      localStorage.setItem("kai_music_pinned", "false");
    } catch {
      // Storage unavailable or full: the setting just is not remembered.
    }
    onClose();
  };

  const togglePin = () => {
    setIsPinned((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("kai_music_pinned", String(next));
      } catch {
        // Storage unavailable or full: the setting just is not remembered.
      }
      return next;
    });
  };

  const submit = async () => {
    const raw = query.trim();
    if (!raw) return;
    const resolved = resolveInputToTrack(raw);
    if (!resolved) {
      setNotice("That link isn't playable here. Paste a video, playlist, or plain song name.");
      return;
    }
    setNotice(null);

    // Direct YouTube link or playlist
    if (resolved.videoId || resolved.playlistId) {
      pushHistory();
      setTrack(resolved);
      setPlaying(true);
      setSearchResults([]);
      setQuery("");
      // Related songs are fetched by the seeding effect once the real title is
      // known: searching the link or id itself only finds this same video.
      return;
    }

    // Plain song name: do NOT auto-play. Fetch search results and list them so user can select
    setSearching(true);
    setNotice(`Searching for “${raw}”…`);
    try {
      const results = await searchYouTubeVideos(raw, 10);
      if (results.length > 0) {
        setNotice(null);
        const items: MusicTrack[] = results.map((r) => ({
          title: r.title,
          videoId: r.videoId,
          playlistId: null,
          query: r.title,
          thumbnail: r.videoId
            ? `https://i.ytimg.com/vi/${encodeURIComponent(r.videoId)}/mqdefault.jpg`
            : null,
        }));
        setSearchResults(items);
        setDrawerMode("search");
        setDrawerOpen(true);
        setShowNextList(false);
        setNotice(`Found ${results.length} results for “${raw}”. Click a song to play:`);
        setQuery("");
        return;
      } else {
        setSearchResults([]);
        setNotice(`No songs found for “${raw}”.`);
      }
    } catch {
      setSearchResults([]);
      setNotice(`Could not complete search for “${raw}”.`);
    } finally {
      setSearching(false);
    }
  };

  const playSearchResult = (item: MusicTrack, index: number) => {
    // Clicking the song that is already playing simply restarts it.
    if (item.videoId && item.videoId === track?.videoId) {
      replayCurrent();
      return;
    }
    pushHistory();
    setTrack(item);
    setPlaying(true);
    setCurrentTime(0);
    setDuration(0);
    setNotice(null);
    // Remaining search results become the queue for next song playback
    const remaining = searchResults.filter((_, i) => i !== index);
    setQueue(remaining);
    // Clear search results now that the user selected and played a song
    setSearchResults([]);
    setDrawerMode("queue");
    setDrawerOpen(false);
    setShowNextList(false);
    setPlaylistItems([]);
    setPlaylistVisible(PLAYLIST_PAGE_SIZE);
    playlistIdRef.current = null;
    playlistItemsRef.current = [];
  };

  return (
    <div
      id="kai-music-modal"
      className={`music-modal-backdrop ${open ? "open" : "closed"} ${isPinned ? "pinned" : ""}`}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isPinned) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="YouTube Music player"
      aria-hidden={!open}
    >
      <div
        ref={panelRef}
        className={`music-modal-dialog music-panel ${isExpanded ? "expanded" : ""} ${
          activeResizeEdge ? `resizing-${activeResizeEdge} is-resizing` : ""
        } ${isDimmed ? "is-dimmed" : ""} ${showDimPopover ? "popover-open" : ""}`}
        style={{
          width: `${panelWidth}px`,
          height: `${panelHeight}px`,
          ...(isDimmed
            ? ({ "--music-custom-opacity": String(dimPercent / 100) } as React.CSSProperties)
            : {}),
        }}
        onClick={(e) => e.stopPropagation()}
        role="document"
        onKeyDown={onPanelKeyDown}
      >
        <div
          className="music-resize-handle music-resize-left"
          onPointerDown={onResizeStart("left")}
          title="Drag border to resize width"
          aria-label="Resize music player width"
        />
        <div
          className="music-resize-top"
          onPointerDown={onResizeStart("top")}
          title="Drag border to resize height"
          aria-label="Resize music player height"
        />
        <div
          className="music-resize-corner"
          onPointerDown={onResizeStart("corner")}
          title="Drag corner to resize player"
          aria-label="Resize music player"
        />
        <div className="modal-header music-head">
          <div className="music-head-title">
            <span className="music-head-badge" aria-hidden="true">
              <Music size={14} aria-hidden="true" />
            </span>
            <h3>YouTube Music</h3>
          </div>
          <div className="music-head-actions">
            <div className="music-dim-group" ref={dimGroupRef}>
              <button
                type="button"
                className={`btn btn-icon ${isDimmed ? "music-control-active" : ""}`}
                onClick={() => {
                  setShowDimPopover((prev) => !prev);
                }}
                title={`Dim opacity (${dimPercent}%)${isDimmed ? " — On" : " — Off"}`}
                aria-label={`Dim player opacity (${dimPercent}%)`}
                aria-pressed={isDimmed}
              >
                <Contrast size={13} />
              </button>
              {showDimPopover &&
                createPortal(
                  <div
                    ref={dimPopoverRef}
                    className="music-dim-popover"
                    role="dialog"
                    aria-label="Adjust dim opacity"
                    style={
                      {
                        left: `${dimPopoverPos.left}px`,
                        top: `${dimPopoverPos.top}px`,
                        "--music-dim-arrow": `${dimPopoverPos.arrow}px`,
                      } as React.CSSProperties
                    }
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="music-dim-header">
                      <div className="music-dim-title">
                        <Contrast size={13} aria-hidden="true" />
                        <span>Dim Opacity</span>
                      </div>
                      <div
                        className="music-dim-toggle-switch"
                        role="group"
                        aria-label="Toggle dim opacity"
                      >
                        <button
                          type="button"
                          className={`music-dim-toggle-btn ${!isDimmed ? "active" : ""}`}
                          onClick={disableDim}
                          aria-pressed={!isDimmed}
                          aria-label="Turn off dimming"
                        >
                          Off
                        </button>
                        <button
                          type="button"
                          className={`music-dim-toggle-btn ${isDimmed ? "active active-on" : ""}`}
                          onClick={() => enableDim()}
                          aria-pressed={isDimmed}
                          aria-label="Turn on dimming"
                        >
                          On
                        </button>
                      </div>
                    </div>
                    <div className="music-dim-body">
                      <div className="music-dim-level-row">
                        <span className="music-dim-level-label">Level</span>
                        <span className="music-dim-val">{dimPercent}%</span>
                      </div>
                      <div className="music-dim-slider-row">
                        <input
                          type="range"
                          min={15}
                          max={100}
                          step={5}
                          value={dimPercent}
                          onChange={(e) => handleDimPercentChange(Number(e.target.value))}
                          className="music-dim-slider"
                          aria-label="Dim opacity percentage slider"
                        />
                      </div>
                      <div className="music-dim-range-labels" aria-hidden="true">
                        <span>15%</span>
                        <span>100%</span>
                      </div>
                      <div className="music-dim-presets">
                        {[25, 40, 60, 80, 100].map((pct) => (
                          <button
                            key={pct}
                            type="button"
                            className={`music-dim-preset-chip ${dimPercent === pct && isDimmed ? "active" : ""}`}
                            onClick={() => enableDim(pct)}
                          >
                            {pct}%
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>,
                  document.body
                )}
            </div>
            <button
              type="button"
              className={`btn btn-icon ${isExpanded || panelWidth >= 460 ? "music-control-active" : ""}`}
              onClick={handleToggleExpand}
              title={
                isExpanded || panelWidth >= 460
                  ? "Restore compact size (360×540)"
                  : "Expand player screen (520×680)"
              }
              aria-label={
                isExpanded || panelWidth >= 460
                  ? "Reset player to default size"
                  : "Expand player screen"
              }
            >
              {isExpanded || panelWidth >= 460 ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
            </button>
            {track && isTauriAvailable() && (
              <button
                type="button"
                className={`btn btn-icon ${pipActive ? "music-control-active" : ""}`}
                onClick={togglePip}
                title={
                  pipActive
                    ? "Bring the video back into the player"
                    : "Pop out into an always-on-top mini player"
                }
                aria-label={pipActive ? "Close mini player window" : "Pop out mini player"}
                aria-pressed={pipActive}
              >
                <PictureInPicture2 size={13} />
              </button>
            )}
            <button
              type="button"
              className={`btn btn-icon ${isPinned ? "music-control-active" : ""}`}
              onClick={togglePin}
              title={isPinned ? "Unpin player" : "Pin player (stay open)"}
              aria-label={isPinned ? "Unpin player" : "Pin player"}
              aria-pressed={isPinned}
            >
              {isPinned ? <PinOff size={13} /> : <Pin size={13} />}
            </button>
            <button
              type="button"
              className="btn btn-icon"
              onClick={handleMinimize}
              title="Minimize to status bar"
              aria-label="Minimize player"
            >
              <Minus size={13} />
            </button>
            <button
              type="button"
              className="btn-close"
              onClick={handleFullCloseAndReset}
              title="Close and reset player"
              aria-label="Close YouTube Music"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <form
          className="music-search"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Search size={14} aria-hidden="true" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Paste a link or search a song"
            aria-label="Song name or YouTube link"
          />
          <button
            type="submit"
            className="music-search-go"
            title="Search songs"
            aria-label="Search"
            disabled={searching}
          >
            <Search size={13} />
          </button>
        </form>
        {notice && (
          <div className="music-notice" role="status">
            {notice}
          </div>
        )}

        <div className="music-body">
          <div className="music-now">
            {/* While the mini window is open this embed stays loaded but parked
                (paused, invisible) so bringing the video back needs no reload. */}
            {src && (!pipActive || src === keptMainSrc) && (
              <iframe
                key={src}
                ref={frameRef}
                aria-hidden={pipActive || undefined}
                tabIndex={pipActive ? -1 : undefined}
                referrerPolicy="no-referrer-when-downgrade"
                onLoad={() => {
                  frameRef.current?.contentWindow?.postMessage(YOUTUBE_LISTENING_HANDSHAKE, "*");
                  sendCommand("setVolume", [volume]);
                  if (mutedRef.current) {
                    sendCommand("mute");
                  } else {
                    sendCommand("unMute");
                  }
                }}
                className={`music-video${pipActive ? " music-video-parked" : ""}`}
                src={src}
                title={track?.title ?? "YouTube player"}
                allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
                allowFullScreen
              />
            )}
            {pipActive && src ? (
              <div className="music-video-empty music-pip-placeholder" role="status">
                <PictureInPicture2 size={22} aria-hidden="true" />
                <span>Playing in the mini player window</span>
                <button type="button" className="music-pip-return" onClick={togglePip}>
                  Bring back to the player
                </button>
              </div>
            ) : src ? null : track && !online ? (
              <div className="music-video-empty music-offline" role="status">
                <WifiOff size={16} aria-hidden="true" />
                <span>No internet connection</span>
                <small>Music comes back when you do.</small>
              </div>
            ) : (
              <div className="music-video-empty">
                <span className="music-empty-badge" aria-hidden="true">
                  <Music size={28} aria-hidden="true" />
                </span>
                <span className="music-empty-title">Ready to play</span>
                <small className="muted-text">Paste a YouTube link or type a song to search</small>
              </div>
            )}
            <div className="music-track-title-bar">
              <h3 className="music-track-title" title={track?.title ?? "Nothing playing"}>
                {track?.title ?? "Nothing playing"}
              </h3>
              {track && (
                <button
                  type="button"
                  className="btn btn-icon music-open-browser-btn"
                  onClick={openOnYouTube}
                  title="Open in YouTube (O)"
                  aria-label="Open in YouTube"
                >
                  <ExternalLink size={12} />
                </button>
              )}
            </div>

            <div className="music-progress-wrap">
              <span className="music-time-label">{formatTime(currentTime)}</span>
              <input
                type="range"
                min={0}
                max={100}
                value={duration > 0 ? progressPercent(currentTime, duration) : 0}
                onChange={handleSeek}
                className="music-progress-slider"
                disabled={!src}
                aria-label="Seek track position"
              />
              <span className="music-time-label">{formatTime(duration)}</span>
            </div>

            <div className="music-controls">
              <button
                type="button"
                className="btn btn-icon music-ctrl-btn"
                onClick={previous}
                disabled={!src}
                title={withKeys("Previous song", "P", shortcutHints?.previous)}
                aria-label="Previous song"
              >
                <SkipBack size={14} />
              </button>
              <button
                type="button"
                className="music-play"
                onClick={togglePlay}
                disabled={!src}
                title={withKeys("Play / pause", "Space", shortcutHints?.playPause)}
                aria-label={playing ? "Pause" : "Play"}
              >
                {playing ? <Pause size={14} /> : <Play size={14} />}
              </button>
              <button
                type="button"
                className={`btn btn-icon music-ctrl-btn${advancing ? " music-ctrl-busy" : ""}`}
                onClick={() => void next()}
                aria-busy={advancing || undefined}
                disabled={!src && queue.length === 0}
                title={withKeys(
                  // A song from a list moves on inside that list, not the queue.
                  track?.playlistId
                    ? "Next song in the list"
                    : queue.length > 0
                      ? `Play next: ${queue[0].title}`
                      : "Next song / replay",
                  "N",
                  shortcutHints?.next
                )}
                aria-label="Next song"
              >
                <SkipForward size={14} />
              </button>
              <button
                type="button"
                className={`btn btn-icon music-ctrl-btn ${showNextList && queue.length > 0 ? "music-control-active" : ""}`}
                onClick={() => void toggleNextList()}
                title={showNextList ? "Hide next playing list" : "Show next playing list"}
                aria-label="Next playing list"
                aria-pressed={showNextList}
              >
                <ListMusic size={14} />
              </button>
              <button
                type="button"
                className={`btn btn-icon music-ctrl-btn ${loop ? "music-control-active" : ""}`}
                onClick={toggleLoop}
                title={loop ? "Disable loop (L)" : "Enable loop (L)"}
                aria-label={loop ? "Disable loop" : "Enable loop"}
                aria-pressed={loop}
              >
                {loop ? <Repeat1 size={14} /> : <Repeat size={14} />}
              </button>
              <button
                type="button"
                className={`btn btn-icon music-ctrl-btn ${isCurrentFavorite ? "music-control-active" : ""}`}
                onClick={toggleFavorite}
                disabled={!track || (!track.videoId && !track.playlistId)}
                title={isCurrentFavorite ? "Remove from favorites" : "Add to favorites"}
                aria-label={isCurrentFavorite ? "Remove from favorites" : "Add to favorites"}
                aria-pressed={isCurrentFavorite}
              >
                <Heart size={14} fill={isCurrentFavorite ? "currentColor" : "none"} />
              </button>
              <div className="music-volume-group" title={`Volume: ${muted ? 0 : volume}%`}>
                <button
                  type="button"
                  className="btn btn-icon music-ctrl-btn"
                  onClick={toggleMute}
                  title={withKeys(muted ? "Unmute" : "Mute", "M", shortcutHints?.mute)}
                  aria-label={muted ? "Unmute" : "Mute"}
                  aria-pressed={muted}
                >
                  {muted || volume === 0 ? (
                    <VolumeX size={14} />
                  ) : volume < 50 ? (
                    <Volume1 size={14} />
                  ) : (
                    <Volume2 size={14} />
                  )}
                </button>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={muted ? 0 : volume}
                  onChange={handleVolumeChange}
                  className="music-volume-slider"
                  aria-label="Volume slider"
                />
              </div>
            </div>
          </div>
        </div>

        {/* Backdrop overlay: clicking outside the bottom slider drawer closes it */}
        {drawerOpen && (
          <div className="music-drawer-backdrop" onClick={closeDrawer} aria-hidden="true" />
        )}

        {/* Bottom-side slider drawer for Next Playing and Search Results */}
        <div
          ref={drawerRef}
          className={`music-queue-drawer ${drawerMode === "search" ? "music-search-results" : "music-next-section music-queue-section"} ${drawerOpen ? "open" : ""}`}
          aria-hidden={!drawerOpen}
        >
          <div className="music-drawer-header">
            <button
              type="button"
              className="music-drawer-back"
              onClick={closeDrawer}
              title="Back"
              aria-label="Back to player"
            >
              <ChevronLeft size={16} />
            </button>
            {drawerMode === "search" ? (
              <span className="music-drawer-title">Search Results ({searchResults.length})</span>
            ) : (
              <div className="music-drawer-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerMode === "queue"}
                  className={`music-drawer-tab ${drawerMode === "queue" ? "active" : ""}`}
                  onClick={() => setDrawerMode("queue")}
                >
                  Next Playing ({queue.length})
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerMode === "favorites"}
                  className={`music-drawer-tab ${drawerMode === "favorites" ? "active" : ""}`}
                  onClick={() => setDrawerMode("favorites")}
                >
                  Favorites ({favorites.length})
                </button>
              </div>
            )}
          </div>

          <div className="music-drawer-list music-track-list">
            {drawerMode === "search" ? (
              searchResults.map((item, idx) => {
                const isCurrent = Boolean(item.videoId && item.videoId === track?.videoId);
                return (
                  <button
                    key={`${item.videoId || idx}-${idx}`}
                    type="button"
                    className={`music-track-item music-search-item${isCurrent ? " music-item-playing" : ""}`}
                    onClick={() => playSearchResult(item, idx)}
                    title={isCurrent ? "Restart this song" : `Play ${item.title}`}
                  >
                    <span className="music-item-index">{idx + 1}</span>
                    {item.videoId ? (
                      <img
                        src={`https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`}
                        alt=""
                        loading="lazy"
                        className="music-item-thumb"
                        onError={(e) => {
                          e.currentTarget.style.display = "none";
                        }}
                      />
                    ) : (
                      <div className="music-item-thumb-placeholder" aria-hidden="true">
                        <Play size={10} />
                      </div>
                    )}
                    <span className="music-item-name">{item.title}</span>
                    {isCurrent ? (
                      <span className="music-eq" aria-label="Now playing">
                        <i />
                        <i />
                        <i />
                      </span>
                    ) : (
                      <Play size={10} className="music-item-play-ico" />
                    )}
                  </button>
                );
              })
            ) : drawerMode === "favorites" ? (
              favorites.length === 0 ? (
                <div className="music-drawer-empty">
                  <span>No favorites yet</span>
                  <small className="muted-text">
                    Play a song and tap the heart to save it here
                  </small>
                </div>
              ) : (
                favorites.map((item, idx) => {
                  const isCurrent = Boolean(item.videoId && item.videoId === track?.videoId);
                  return (
                    <div
                      key={`${item.videoId || item.playlistId}-${idx}`}
                      role="button"
                      tabIndex={0}
                      className={`music-track-item music-queue-item music-favorite-item${isCurrent ? " music-item-playing" : ""}`}
                      onClick={() => playFavorite(item, idx)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          playFavorite(item, idx);
                        }
                      }}
                      title={isCurrent ? "Restart this song" : `Play ${item.title}`}
                    >
                      <span className="music-item-index">{idx + 1}</span>
                      {item.videoId ? (
                        <img
                          src={`https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`}
                          alt=""
                          loading="lazy"
                          className="music-item-thumb"
                          onError={(e) => {
                            e.currentTarget.style.display = "none";
                          }}
                        />
                      ) : (
                        <div className="music-item-thumb-placeholder" aria-hidden="true">
                          <Play size={10} />
                        </div>
                      )}
                      <span className="music-item-name music-queue-name">{item.title}</span>
                      {isCurrent ? (
                        <span className="music-eq" aria-label="Now playing">
                          <i />
                          <i />
                          <i />
                        </span>
                      ) : (
                        <Play size={10} className="music-item-play-ico music-queue-play-ico" />
                      )}
                      <button
                        type="button"
                        className="music-fav-remove"
                        title="Remove from favorites"
                        aria-label={`Remove ${item.title} from favorites`}
                        onClick={(e) => {
                          e.stopPropagation();
                          removeFavorite(idx);
                        }}
                      >
                        <Heart size={11} fill="currentColor" />
                      </button>
                    </div>
                  );
                })
              )
            ) : queue.length === 0 && !track ? (
              <div className="music-drawer-empty">
                <span>No upcoming songs in list</span>
                <small className="muted-text">
                  Search for a song or click Next to add suggestions
                </small>
              </div>
            ) : (
              <>
                {/* Pinned row: what's playing now, always visible in the list. */}
                {track && (
                  <button
                    type="button"
                    className="music-track-item music-queue-now music-item-playing"
                    onClick={replayCurrent}
                    title="Restart this song"
                    aria-label={`Now playing: ${track.title}`}
                  >
                    <span className="music-eq" aria-hidden="true">
                      <i />
                      <i />
                      <i />
                    </span>
                    {track.videoId ? (
                      <img
                        src={`https://i.ytimg.com/vi/${encodeURIComponent(track.videoId)}/mqdefault.jpg`}
                        alt=""
                        loading="lazy"
                        className="music-item-thumb"
                        onError={(e) => {
                          e.currentTarget.style.display = "none";
                        }}
                      />
                    ) : (
                      <div className="music-item-thumb-placeholder" aria-hidden="true">
                        <Pause size={10} />
                      </div>
                    )}
                    <span className="music-item-name">{track.title}</span>
                    <span className="music-now-tag">Now</span>
                  </button>
                )}
                {track?.playlistId && queue.length === 0 ? (
                  playlistLoading ? (
                    <div className="music-drawer-empty">
                      <span>Loading playlist…</span>
                    </div>
                  ) : playlistItems.length > 0 ? (
                    <>
                      {playlistItems.slice(0, playlistVisible).map((item, idx) => {
                        const isCurrent = Boolean(item.videoId && item.videoId === track?.videoId);
                        return (
                          <button
                            key={`${item.videoId || idx}-${idx}`}
                            type="button"
                            className={`music-track-item music-queue-item${isCurrent ? " music-item-playing" : ""}`}
                            onClick={() => playPlaylistItem(item)}
                            title={isCurrent ? "Restart this song" : `Play ${item.title}`}
                          >
                            <span className="music-item-index">{idx + 1}</span>
                            {item.videoId ? (
                              <img
                                src={`https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`}
                                alt=""
                                loading="lazy"
                                className="music-item-thumb"
                                onError={(e) => {
                                  e.currentTarget.style.display = "none";
                                }}
                              />
                            ) : (
                              <div className="music-item-thumb-placeholder" aria-hidden="true">
                                <Play size={10} />
                              </div>
                            )}
                            <span className="music-item-name music-queue-name">{item.title}</span>
                            {isCurrent ? (
                              <span className="music-eq" aria-label="Now playing">
                                <i />
                                <i />
                                <i />
                              </span>
                            ) : (
                              <Play
                                size={10}
                                className="music-item-play-ico music-queue-play-ico"
                              />
                            )}
                          </button>
                        );
                      })}
                      {playlistVisible < playlistItems.length && (
                        <button
                          type="button"
                          className="music-list-clear"
                          style={{ margin: "8px auto", display: "block" }}
                          onClick={() => setPlaylistVisible((v) => v + PLAYLIST_PAGE_SIZE)}
                        >
                          Load more
                        </button>
                      )}
                    </>
                  ) : (
                    <div className="music-drawer-empty">
                      <span>Playing a YouTube playlist</span>
                      <small className="muted-text">
                        Next advances inside the playlist itself.
                      </small>
                    </div>
                  )
                ) : (
                  <>
                    {queue.map((item, idx) => {
                      const isCurrent = Boolean(item.videoId && item.videoId === track?.videoId);
                      return (
                        <button
                          key={`${item.videoId || idx}-${idx}`}
                          type="button"
                          className={`music-track-item music-queue-item${isCurrent ? " music-item-playing" : ""}`}
                          onClick={() => playQueueIndex(idx)}
                          title={isCurrent ? "Restart this song" : `Play ${item.title}`}
                        >
                          <span className="music-item-index">{idx + 1}</span>
                          {item.videoId ? (
                            <img
                              src={`https://i.ytimg.com/vi/${encodeURIComponent(item.videoId)}/mqdefault.jpg`}
                              alt=""
                              loading="lazy"
                              className="music-item-thumb"
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                            />
                          ) : (
                            <div className="music-item-thumb-placeholder" aria-hidden="true">
                              <Play size={10} />
                            </div>
                          )}
                          <span className="music-item-name music-queue-name">{item.title}</span>
                          {isCurrent ? (
                            <span className="music-eq" aria-label="Now playing">
                              <i />
                              <i />
                              <i />
                            </span>
                          ) : (
                            <Play size={10} className="music-item-play-ico music-queue-play-ico" />
                          )}
                        </button>
                      );
                    })}
                    {queue.length > 0 && !track?.playlistId && (
                      <button
                        type="button"
                        className="music-list-clear"
                        style={{ margin: "8px auto", display: "block" }}
                        disabled={suggestLoading}
                        onClick={() => void loadMoreSuggestions()}
                      >
                        {suggestLoading ? "Loading…" : "Load more suggestions"}
                      </button>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
