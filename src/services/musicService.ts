/**
 * Music Time service: turns what the user typed into a YouTube embed.
 * Nothing is stored locally — YouTube owns search, playlists and playback.
 * - YouTube video link (watch / youtu.be / music.youtube.com / shorts / live)
 *   -> direct embed; a `list=` in the link makes it a playlist embed.
 * - Playlist link -> playlist embed.
 * - Plain text -> NOT embedded. YouTube retired the `listType=search` embed
 *   (it now renders Error 153) and resolving text to a videoId needs a
 *   server-side search API call: scraping `youtube.com/results` from the
 *   WebView is blocked by CORS and, when it accidentally succeeds, the
 *   first `"videoId"` in the HTML is unrelated to the query (a random
 *   video). Plain text therefore stays a browser-search action instead of
 *   a guessed embed.
 */

export interface MusicTrack {
  title: string;
  videoId: string | null;
  playlistId: string | null;
  query: string;
  thumbnail?: string | null;
}

/** YouTube's medium thumbnail for a video; null without one. */
export function videoThumbnail(videoId: string | null | undefined): string | null {
  return videoId ? `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/mqdefault.jpg` : null;
}

/** A search, suggestion or playlist result as a playable track. */
export function trackFromVideo(result: { videoId: string; title: string }): MusicTrack {
  return {
    title: result.title,
    videoId: result.videoId,
    playlistId: null,
    query: result.title,
    thumbnail: videoThumbnail(result.videoId),
  };
}

/** Key of the queue older versions persisted; removed on first run. */
const LEGACY_QUEUE_KEY = "kai_music_queue_v1";

/** Extract an 11-char YouTube videoId from watch / short / live / share URLs. */
function extractVideoId(input: string): string | null {
  const s = input.trim();
  if (!s) return null;
  const patterns = [
    /[?&]v=([\w-]{11})/,
    /youtu\.be\/([\w-]{11})/,
    /youtube\.com\/(shorts|live|embed)\/([\w-]{11})/,
    /music\.youtube\.com\/watch\?[^#]*v=([\w-]{11})/,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (m) {
      const cand = m[m.length - 1];
      if (cand && /^[\w-]{11}$/.test(cand)) return cand;
    }
  }
  // Raw 11-char id pasted directly.
  if (/^[\w-]{11}$/.test(s)) return s;
  return null;
}

/** Extract a playlist id from any YouTube link carrying `list=`. */
export function extractPlaylistId(input: string): string | null {
  if (!isYouTubeUrl(input)) return null;
  const m = /[?&]list=([\w-]{10,64})/.exec(input);
  return m ? m[1] : null;
}

function isYouTubeUrl(input: string): boolean {
  const s = input.trim().toLowerCase();
  return s.includes("youtube.com/") || s.includes("youtu.be/") || s.includes("music.youtube.com");
}

export interface MusicPreset {
  id: string;
  title: string;
  videoId: string;
}

const CURATED_PRESETS: MusicPreset[] = [
  // Every preset must allow embedding: the Lofi Girl live radio (jfKfPfyJRdk)
  // returns YouTube error 101/150 in an embed, which left "random" with a dead
  // player one pick in four.
  { id: "lofi-girl", title: "Lofi Study Session", videoId: "lTRiuFIWV54" },
  { id: "synthwave", title: "Synthwave Radio", videoId: "4xDzrJKXOOY" },
  { id: "chillhop", title: "Chillhop Radio", videoId: "5yx6BWlEVcY" },
  { id: "coding-focus", title: "Deep Focus Beats", videoId: "0w80F8FffQ4" },
];

function getRandomPreset(): MusicTrack {
  const item = CURATED_PRESETS[Math.floor(Math.random() * CURATED_PRESETS.length)];
  return {
    title: item.title,
    videoId: item.videoId,
    playlistId: null,
    query: item.videoId,
    thumbnail: videoThumbnail(item.videoId),
  };
}

/** Resolve user input into a playable track (link -> direct, text -> search). */
export function resolveInputToTrack(input: string): MusicTrack | null {
  const raw = input.trim().slice(0, 300);
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (
    lower === "random" ||
    lower === "random video" ||
    lower === "random music" ||
    lower === "random song"
  ) {
    return getRandomPreset();
  }
  const videoId = extractVideoId(raw);
  const playlistId = extractPlaylistId(raw);
  if (videoId || playlistId) {
    return {
      title: videoId && !playlistId ? "YouTube video" : "YouTube playlist",
      videoId,
      playlistId,
      query: raw,
      thumbnail: videoThumbnail(videoId),
    };
  }
  if (isYouTubeUrl(raw)) return null; // unparseable link
  return { title: raw.slice(0, 80), videoId: null, playlistId: null, query: raw };
}

/** Placeholder titles a track carries until YouTube reports the real one. */
const PLACEHOLDER_TITLES = new Set(["youtube video", "youtube playlist"]);

/**
 * The words to search with for songs related to `track`, or null when there is
 * nothing meaningful yet.
 *
 * `searchYouTubeVideos` answers any input that contains a video id or link with
 * that same single video, so seeding a "related songs" search with a pasted
 * link (query = the URL) or a preset (query = the bare id) can only ever find
 * the song that is already playing: Next replayed it, auto-advance behaved like
 * loop, and the suggestion queue stayed empty. Plain-words queries (search
 * results) are used as they are; otherwise the real title, once YouTube has
 * reported it, is the seed.
 */
export function relatedSearchSeed(track: MusicTrack | null): string | null {
  if (!track) return null;
  const query = track.query?.trim() ?? "";
  if (query && extractVideoId(query) === null && !isYouTubeUrl(query)) return query;
  const title = track.title.trim();
  if (title && !PLACEHOLDER_TITLES.has(title.toLowerCase())) return title;
  return null;
}

/** A YouTube mix (`RD…`, e.g. a YouTube Music link's `RDAMVM<id>`): an
 *  endless list YouTube builds around a song, with no playlist page. */
export function isMixPlaylist(playlistId: string | null | undefined): boolean {
  return Boolean(playlistId?.startsWith("RD"));
}

/** True when YouTube can move to a next item (playlists only). */
export function hasNextItem(track: MusicTrack | null): boolean {
  return Boolean(track?.playlistId);
}

/** A plain http(s) origin such as `http://localhost:1420` or `http://tauri.localhost`. */
const WEB_ORIGIN = /^https?:\/\/[^/\s]+$/i;

/**
 * The page's origin when it is a normal web origin YouTube accepts, else null
 * (opaque `null`, `file://`, or the `tauri://localhost` scheme of the macOS /
 * Linux desktop builds).
 */
export function currentWebOrigin(): string | null {
  if (typeof window === "undefined") return null;
  const origin = window.location?.origin;
  return typeof origin === "string" && WEB_ORIGIN.test(origin) ? origin : null;
}

/** The local relay page's address, the only form `setMusicRelay` accepts. */
const RELAY_URL = /^http:\/\/localhost:\d{1,5}\/youtube-relay\.html$/;

let relayUrl: string | null = null;

/**
 * Uses the desktop app's local relay page (`src-tauri/src/music_relay.rs`) to
 * host the embed. Where this page's own origin is not one YouTube accepts
 * (`tauri://localhost` on macOS / Linux), the embed then runs inside that
 * `http://localhost` page, which passes commands and reports through, so the
 * player buttons work there too. Null (or anything else) turns it off.
 */
export function setMusicRelay(url: string | null): void {
  relayUrl = typeof url === "string" && RELAY_URL.test(url) ? url : null;
}

/** The relay page's origin, when it is in use. */
export function musicRelayOrigin(): string | null {
  return relayUrl ? new URL(relayUrl).origin : null;
}

/**
 * Uses the relay a src built by `embedSrcForTrack` points at (the mini window
 * gets its src from the main window, which already checked that relay).
 */
export function adoptMusicRelayFrom(src: string | null): void {
  if (!src) return;
  const base = src.split("?")[0];
  if (RELAY_URL.test(base)) setMusicRelay(base);
}

/** The message the relay page posts to the page that frames it, once loaded. */
export const MUSIC_RELAY_READY = "kai-relay-ready";

/**
 * This page's origin as the relay page is told it (its `parent` parameter): the relay posts
 * to that origin alone, and only if it is one of the app's own (`PARENT_ORIGINS` in
 * `src-tauri/src/music_relay.rs`). Spelled from the scheme and host because a URL parser
 * may call a custom scheme's origin opaque (`"null"`) where the webview reports
 * `tauri://localhost`.
 */
function relayParentOrigin(): string {
  const loc = typeof window === "undefined" ? undefined : window.location;
  if (!loc) return "";
  return loc.protocol === "tauri:" ? `${loc.protocol}//${loc.host}` : loc.origin;
}

/** The relay page's address with this page as its parent, hosting `embed` if given. */
export function relayPageUrl(relay: string, embed?: string): string {
  const params = new URLSearchParams({ parent: relayParentOrigin() });
  if (embed) params.set("src", embed);
  return `${relay}?${params.toString()}`;
}

/**
 * What every frame holding the YouTube player (or the relay page that hosts it) may do: run
 * its scripts in its own origin and present (cast). Not navigate the app's window
 * (`allow-top-navigation*`), open windows or submit forms; the player's own links are
 * replaced by the app's "Open in browser".
 */
export const PLAYER_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-presentation";

/**
 * True when the relay page loads inside this page and says so. A webview that
 * refuses to frame it (e.g. a mixed-content rule for `http://localhost` inside
 * `tauri://localhost`) never answers, and the relay is then not used.
 */
export function relayAnswers(url: string, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") {
      resolve(false);
      return;
    }
    const origin = new URL(url).origin;
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", PLAYER_FRAME_SANDBOX);
    frame.style.display = "none";
    frame.setAttribute("aria-hidden", "true");
    frame.tabIndex = -1;
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      window.removeEventListener("message", onMessage);
      window.clearTimeout(timer);
      frame.remove();
      resolve(ok);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.origin === origin && e.source === frame.contentWindow && e.data === MUSIC_RELAY_READY) {
        finish(true);
      }
    };
    window.addEventListener("message", onMessage);
    const timer = window.setTimeout(() => finish(false), timeoutMs);
    frame.src = relayPageUrl(url);
    document.body.appendChild(frame);
  });
}

/**
 * Asks the desktop app for its relay page, where this page's origin cannot
 * control the embed, and uses it once it is confirmed to load here. A no-op
 * where the page's own origin works (Windows, the browser).
 */
export async function initMusicRelay(): Promise<void> {
  if (currentWebOrigin() !== null) return;
  try {
    const { isTauriAvailable } = await import("./ptyService");
    if (!isTauriAvailable()) return;
    const { invoke } = await import("@tauri-apps/api/core");
    const url = await invoke<string>("music_relay_url");
    if (RELAY_URL.test(url) && (await relayAnswers(url))) setMusicRelay(url);
  } catch {
    // No relay: the embed shows YouTube's own controls instead.
  }
}

const EMBED_HOST = "https://www.youtube-nocookie.com";

/**
 * Starts the connection to the player's host early, so the first song starts sooner.
 * Called when the music player opens, never at launch: a `<link rel="preconnect">` in
 * index.html contacted YouTube's servers (DNS + TLS) on every start, for users who never
 * open the player. Safe to call repeatedly.
 */
export function preconnectMusicEmbed(): void {
  try {
    if (typeof document === "undefined") return;
    const exists = Array.from(document.head.querySelectorAll('link[rel="preconnect"]')).some(
      (l) => l.getAttribute("href") === EMBED_HOST
    );
    if (exists) return;
    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = EMBED_HOST;
    document.head.appendChild(link);
  } catch {
    // An optimisation only.
  }
}

/**
 * True when the embed can be remote-controlled from this page. The embed only
 * honours postMessage commands from the origin it was told about: this page's,
 * or the relay page's. False when `embedSrcForTrack` had to use a placeholder.
 */
export function canControlEmbed(): boolean {
  return currentWebOrigin() !== null || relayUrl !== null;
}

/**
 * Embed src for a track, or null when there is nothing embeddable.
 * `muted` and `loop` only apply at load; later changes use commands.
 * `startSeconds` resumes playback at that position on a rebuild (loop-off,
 * moving the video to or from the picture-in-picture window); `autoplay: false`
 * lets such a rebuild stay paused when the song was paused.
 * Query-only tracks (plain song names) return null: the deprecated
 * `listType=search` embed renders Error 153, so callers must offer the
 * browser-search fallback instead of embedding a guess.
 */
export function embedSrcForTrack(
  track: MusicTrack,
  muted = false,
  loop = false,
  startSeconds = 0,
  autoplay = true
): string | null {
  // `origin` must be the page's REAL origin: the embed only accepts commands
  // (play / pause / mute / seek / volume) from that origin and only posts its
  // telemetry (title, time, state) back to it. Substituting another origin
  // leaves the player deaf to every button while the UI still toggles.
  // That covers the desktop app on Windows, which serves the UI from
  // `http://tauri.localhost`. Only a non-web scheme (`tauri://localhost` on
  // macOS / Linux) is rejected by YouTube's embed validator (Error 153), so
  // only there do we fall back to a placeholder origin; the player then loads
  // but cannot be remote-controlled (see `canControlEmbed`).
  // Without a usable origin of its own, the page hosts the embed in the relay,
  // whose origin YouTube accepts (it sets the same value itself).
  const relay = currentWebOrigin() === null ? musicRelayOrigin() : null;
  const origin = currentWebOrigin() ?? relay;
  const originParam = origin
    ? `&origin=${encodeURIComponent(origin)}`
    : `&origin=${encodeURIComponent("https://www.youtube-nocookie.com")}&widget_referrer=${encodeURIComponent("https://www.youtube-nocookie.com")}`;

  const loopParam = loop && track.videoId ? `&loop=1&playlist=${track.videoId}` : "";
  const startParam = startSeconds > 0 ? `&start=${Math.max(0, Math.floor(startSeconds))}` : "";
  // Without a controllable origin our buttons cannot reach the player, so show
  // YouTube's own controls instead of leaving the video with no way to operate it.
  const controls = origin ? 0 : 1;
  const tail = `autoplay=${autoplay ? 1 : 0}&rel=0&controls=${controls}&enablejsapi=1${originParam}${muted ? "&mute=1" : ""}${loopParam}${startParam}`;
  const viaRelay = (embed: string) => (relay && relayUrl ? relayPageUrl(relayUrl, embed) : embed);
  if (track.videoId) {
    // Loop-one wins over the mix: a YouTube Music link carries `list=RDAMVM…`,
    // and `loop=1` next to `list=` repeats the whole list, not this song.
    const list = track.playlistId && !loopParam ? `&list=${track.playlistId}` : "";
    return viaRelay(`https://www.youtube-nocookie.com/embed/${track.videoId}?${tail}${list}`);
  }
  if (track.playlistId) {
    return viaRelay(
      `https://www.youtube-nocookie.com/embed?listType=playlist&list=${track.playlistId}&${tail}`
    );
  }
  return null;
}

export interface YouTubeVideoResult {
  videoId: string;
  title: string;
}

/**
 * Searches YouTube for a query string via backend Tauri invoke (avoiding WebView CORS)
 * with automatic fallback to dev-server proxy in browser environment.
 * Returns up to `limit` items with videoId and title.
 */
export async function searchYouTubeVideos(query: string, limit = 8): Promise<YouTubeVideoResult[]> {
  const raw = query.trim();
  if (!raw) return [];
  const existingId = extractVideoId(raw);
  if (existingId) {
    return [{ videoId: existingId, title: "YouTube Video" }];
  }
  try {
    const { isTauriAvailable } = await import("./ptyService");
    if (isTauriAvailable()) {
      const { invoke } = await import("@tauri-apps/api/core");
      const list = await invoke<{ video_id: string; title: string }[]>(
        "search_youtube_videos_cmd",
        { query: raw, limit }
      );
      if (Array.isArray(list) && list.length > 0) {
        return list
          .filter((item) => item?.video_id && /^[\w-]{11}$/.test(item.video_id))
          .map((item) => ({
            videoId: item.video_id,
            title: item.title,
          }));
      }
    }
  } catch {
    // Backend search failed or Tauri unavailable
  }

  // Fallback for browser / dev-server environment (via Vite dev server middleware)
  try {
    if (typeof fetch !== "undefined") {
      const res = await fetch(`/api/youtube-search?q=${encodeURIComponent(raw)}`);
      if (res.ok) {
        const list = (await res.json()) as { videoId: string; title: string }[];
        if (Array.isArray(list) && list.length > 0) {
          return list
            .filter((item) => item?.videoId && /^[\w-]{11}$/.test(item.videoId))
            .slice(0, limit);
        }
      }
    }
  } catch {
    // ignore
  }

  return [];
}

/**
 * Fetches the ordered song list of a YouTube playlist (videoId + title).
 * Uses the backend Tauri command first (video/ playlist page), falls back to
 * the Vite dev-server middleware when Tauri is not available (browser/dev).
 * Returns [] when the playlist cannot be fetched (private, empty, blocked).
 * `videoId` centres a mix (see `isMixPlaylist`) on that song: a mix has no
 * fixed list, only the songs around the one it is playing.
 */
export async function fetchPlaylistVideos(
  playlistId: string,
  limit = 48,
  videoId?: string | null
): Promise<YouTubeVideoResult[]> {
  const clean = playlistId.trim();
  if (!/^[A-Za-z0-9_-]{10,64}$/.test(clean)) return [];
  const seed = videoId && /^[\w-]{11}$/.test(videoId) ? videoId : null;
  const toResults = (rows: { video_id?: string; videoId?: string; title?: string }[]) =>
    rows
      .filter((r) => r?.title && (r.video_id ?? r.videoId))
      .map((r) => ({
        videoId: String(r.video_id ?? r.videoId),
        title: r.title as string,
      }))
      .filter((r) => /^[\w-]{11}$/.test(r.videoId))
      .slice(0, limit);

  try {
    const { isTauriAvailable } = await import("./ptyService");
    if (isTauriAvailable()) {
      const { invoke } = await import("@tauri-apps/api/core");
      const list = await invoke<{ video_id: string; title: string }[]>(
        "fetch_youtube_playlist_cmd",
        { playlistId: clean, limit, videoId: seed }
      );
      const mapped = toResults(Array.isArray(list) ? list : []);
      if (mapped.length > 0) return mapped;
    }
  } catch {
    // Backend playlist fetch failed or Tauri unavailable
  }

  // Fallback for browser / dev-server environment (Vite dev middleware)
  try {
    if (typeof fetch !== "undefined") {
      const res = await fetch(
        `/api/youtube-playlist?list=${encodeURIComponent(clean)}&limit=${limit}${seed ? `&v=${seed}` : ""}`
      );
      if (res.ok) {
        const mapped = toResults((await res.json()) as { videoId: string; title: string }[]);
        if (mapped.length > 0) return mapped;
      }
    }
  } catch {
    // ignore
  }
  return [];
}

/**
 * Searches YouTube for a query string via backend Tauri invoke (avoiding WebView CORS).
 * Returns the 11-char videoId or null if search failed/unavailable.
 */
export async function searchYouTubeVideoId(query: string): Promise<string | null> {
  const raw = query.trim();
  if (!raw) return null;
  const existingId = extractVideoId(raw);
  if (existingId) return existingId;
  const results = await searchYouTubeVideos(raw, 1);
  return results[0]?.videoId ?? null;
}

/**
 * Link that opens this track on youtube.com. Only the exact shapes the backend
 * allow-list accepts (`watch?v=`, `playlist?list=`, `results?search_query=`),
 * with search words reduced to letters, marks and digits joined by `+`.
 */
export function watchUrlForTrack(track: MusicTrack): string {
  if (track.videoId) return `https://www.youtube.com/watch?v=${track.videoId}`;
  if (track.playlistId) return `https://www.youtube.com/playlist?list=${track.playlistId}`;
  const words = track.query
    .replace(/[^\p{L}\p{M}\p{N}._~-]+/gu, "+")
    .replace(/^\++|\++$/g, "")
    .slice(0, 200)
    .replace(/\++$/, "");
  return `https://www.youtube.com/results?search_query=${words || "music"}`;
}

/** Only messages from trusted YouTube origins are accepted as player telemetry. */
export function isYouTubeEmbedOrigin(origin: string): boolean {
  if (origin === "https://www.youtube.com" || origin === "https://www.youtube-nocookie.com") {
    return true;
  }
  // The local relay page passes the embed's reports on (see `setMusicRelay`).
  return relayUrl !== null && origin === musicRelayOrigin();
}

/**
 * Handshake an embed with `enablejsapi=1` waits for before it starts posting
 * `infoDelivery` (currentTime / duration / playerState) messages. This is the
 * same protocol the official IFrame API script uses, without loading remote
 * script (CSP keeps `script-src 'self'`).
 */
export const YOUTUBE_LISTENING_HANDSHAKE = JSON.stringify({
  event: "listening",
  id: 1,
  channel: "widget",
});

/** IFrame Player API functions this app calls; a misspelt one is silently ignored by YouTube. */
export type YouTubeCommand =
  | "playVideo"
  | "pauseVideo"
  | "nextVideo"
  | "previousVideo"
  | "mute"
  | "unMute"
  | "seekTo"
  | "setVolume";

/** Control message for an embed that was loaded with `enablejsapi=1`. */
export function youtubeCommand(func: YouTubeCommand, args: unknown = ""): string {
  return JSON.stringify({ event: "command", func, args });
}

export interface YouTubePlayerTelemetry {
  currentTime?: number;
  duration?: number;
  /** -1 unstarted, 0 ended, 1 playing, 2 paused, 3 buffering, 5 cued */
  playerState?: number;
  /** Title YouTube reports for the current video. */
  title?: string;
  /** Video the embed is on now; differs from the loaded one once a list advances. */
  videoId?: string;
  /** YouTube `onError` code: the embed cannot play this video at all. */
  error?: number;
}

/**
 * Plain-language reason for a YouTube embed `onError` code. Without this the
 * player kept claiming it was playing (and the footer showed "Pause") for a
 * video that could never start.
 */
export function describePlayerError(code: number): string {
  switch (code) {
    case 2:
      return "YouTube rejected that video link. Try another song.";
    case 5:
      return "The video player hit an error. Try again or pick another song.";
    case 100:
      return "That video was removed or is private. Try another song.";
    case 101:
    case 150:
      return "The owner of that video doesn't allow it to play in an embedded player. Try another song, or open it on YouTube.";
    case 153:
      return "YouTube blocked the embedded player for this video. Try another song, or open it on YouTube.";
    default:
      return `That video can't be played here (YouTube error ${code}). Try another song.`;
  }
}

function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Parse a postMessage payload from a YouTube embed. Returns null for anything
 * that is not player telemetry (other origins' payloads, malformed JSON,
 * unrelated events), so callers can ignore it safely.
 */
export function parseYouTubePlayerMessage(data: unknown): YouTubePlayerTelemetry | null {
  if (typeof data !== "string" || data.length > 8192) return null;
  let msg: unknown;
  try {
    msg = JSON.parse(data);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object") return null;
  const { event, info } = msg as { event?: unknown; info?: unknown };
  if (event === "onError") {
    const error = finiteNumber(info);
    return error !== undefined ? { error } : null;
  }
  if (event === "onStateChange") {
    const playerState = finiteNumber(info);
    return playerState !== undefined ? { playerState } : null;
  }
  if (event === "infoDelivery" && info && typeof info === "object") {
    const i = info as Record<string, unknown>;
    const out: YouTubePlayerTelemetry = {};
    const currentTime = finiteNumber(i.currentTime);
    const duration = finiteNumber(i.duration);
    const playerState = finiteNumber(i.playerState);
    if (currentTime !== undefined) out.currentTime = currentTime;
    if (duration !== undefined) out.duration = duration;
    if (playerState !== undefined) out.playerState = playerState;
    const videoData = i.videoData;
    if (videoData && typeof videoData === "object") {
      const title = (videoData as Record<string, unknown>).title;
      if (typeof title === "string" && title.trim()) out.title = title.trim().slice(0, 80);
      const videoId = (videoData as Record<string, unknown>).video_id;
      if (typeof videoId === "string" && /^[A-Za-z0-9_-]{11}$/.test(videoId)) out.videoId = videoId;
    }
    return Object.keys(out).length > 0 ? out : null;
  }
  return null;
}

/** Whole-number playback percentage (0-100); 0 when the duration is unknown. */
/**
 * Window event carrying the exact playback position (`detail`: a 0-100 number
 * with decimals). The footer's thin progress bar listens to it so it moves
 * continuously without re-rendering the whole app, which the whole-number
 * `onProgressChange` path would do on every tick.
 */
export const MUSIC_PROGRESS_EVENT = "kai-music-progress";

export function progressPercent(currentTime: number, duration: number): number {
  if (!(duration > 0) || !(currentTime > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((currentTime / duration) * 100)));
}

/** Remove the queue older versions saved locally; the player keeps nothing now. */
export function clearLegacyQueue(): void {
  try {
    localStorage.removeItem(LEGACY_QUEUE_KEY);
  } catch {
    // storage unavailable: nothing to clean
  }
}

/** localStorage key for the player's favorite songs. */
const FAVORITES_KEY = "kai_music_favorites";

/** Favorites kept locally, so the list cannot grow without bound. */
const MAX_FAVORITES = 50;

/** True when a track carries something playable (a video or playlist id). */
function isPlayableTrack(t: unknown): t is MusicTrack {
  if (!t || typeof t !== "object") return false;
  const track = t as Partial<MusicTrack>;
  return (
    typeof track.title === "string" &&
    track.title.trim().length > 0 &&
    (typeof track.videoId === "string" || typeof track.playlistId === "string")
  );
}

function sanitizeFavorite(t: MusicTrack): MusicTrack {
  return {
    title: t.title.trim().slice(0, 200),
    videoId: t.videoId && /^[\w-]{11}$/.test(t.videoId) ? t.videoId : null,
    playlistId: t.playlistId && /^[\w-]{10,64}$/.test(t.playlistId) ? t.playlistId : null,
    query: typeof t.query === "string" ? t.query.slice(0, 300) : t.title,
    thumbnail: typeof t.thumbnail === "string" ? t.thumbnail.slice(0, 512) : null,
  };
}

/** Favorites persisted in localStorage (bounded, oldest dropped first). */
export function loadFavorites(): MusicTrack[] {
  try {
    const raw = localStorage.getItem(FAVORITES_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isPlayableTrack)
      .map(sanitizeFavorite)
      .filter((t) => t.videoId || t.playlistId)
      .slice(-MAX_FAVORITES);
  } catch {
    return [];
  }
}

export function saveFavorites(list: MusicTrack[]): void {
  try {
    const bounded = list.filter((t) => t.videoId || t.playlistId).slice(-MAX_FAVORITES);
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(bounded));
  } catch {
    // storage unavailable: favorites stay session-only
  }
}

/** Two tracks are "the same song" by video id (falling back to playlist id). */
export function sameTrackIdentity(a: MusicTrack, b: MusicTrack): boolean {
  if (a.videoId && b.videoId) return a.videoId === b.videoId;
  if (a.playlistId && b.playlistId) return a.playlistId === b.playlistId;
  return false;
}

/** Is `track` already in the favorites list? */
export function isFavoriteTrack(track: MusicTrack, favorites: MusicTrack[]): boolean {
  return favorites.some((f) => sameTrackIdentity(f, track));
}

/** Pure toggle: returns a new favorites list with the track added or removed. */
export function toggleFavoriteTrack(track: MusicTrack, favorites: MusicTrack[]): MusicTrack[] {
  if (isFavoriteTrack(track, favorites)) {
    return favorites.filter((f) => !sameTrackIdentity(f, track));
  }
  return [...favorites, sanitizeFavorite(track)].slice(-MAX_FAVORITES);
}
