import type { FC, ReactNode } from "react";
import { Heart, Play } from "lucide-react";
import { videoThumbnail, type MusicTrack } from "../../services/musicService";

/**
 * One song in the music drawer's lists (search results, Next Playing, a playlist, Favorites).
 * Presentation only: the panel decides what a click plays. The four lists used to repeat this
 * markup inline, each a near copy of the others.
 */

/** A song's thumbnail, or `placeholder` when it has no video (or the image fails to load). */
export const MusicThumb: FC<{ videoId: string | null; placeholder: ReactNode }> = ({
  videoId,
  placeholder,
}) =>
  videoId ? (
    <img
      src={videoThumbnail(videoId) ?? undefined}
      alt=""
      loading="lazy"
      className="music-item-thumb"
      onError={(e) => {
        e.currentTarget.style.display = "none";
      }}
    />
  ) : (
    <div className="music-item-thumb-placeholder" aria-hidden="true">
      {placeholder}
    </div>
  );

/** The animated "now playing" bars. */
export const NowPlayingBars: FC<{ label?: string }> = ({ label }) => (
  <span className="music-eq" {...(label ? { "aria-label": label } : { "aria-hidden": true })}>
    <i />
    <i />
    <i />
  </span>
);

interface MusicTrackRowProps {
  item: MusicTrack;
  /** Position in its list (shown 1-based). */
  index: number;
  /** The song is the one playing: a click restarts it. */
  isCurrent: boolean;
  /** Which list the row is in; it decides the row's classes (and Favorites' remove button). */
  list: "search" | "queue" | "favorites";
  onPlay: () => void;
  /** Favorites only: take the song off the list. */
  onRemove?: () => void;
}

export const MusicTrackRow: FC<MusicTrackRowProps> = ({
  item,
  index,
  isCurrent,
  list,
  onPlay,
  onRemove,
}) => {
  const queueLike = list !== "search";
  const listClass =
    list === "search"
      ? "music-search-item"
      : list === "favorites"
        ? "music-queue-item music-favorite-item"
        : "music-queue-item";
  const className = `music-track-item ${listClass}${isCurrent ? " music-item-playing" : ""}`;
  const title = isCurrent ? "Restart this song" : `Play ${item.title}`;
  const content = (
    <>
      <span className="music-item-index">{index + 1}</span>
      <MusicThumb videoId={item.videoId} placeholder={<Play size={10} />} />
      <span className={queueLike ? "music-item-name music-queue-name" : "music-item-name"}>
        {item.title}
      </span>
      {isCurrent ? (
        <NowPlayingBars label="Now playing" />
      ) : (
        <Play
          size={10}
          className={queueLike ? "music-item-play-ico music-queue-play-ico" : "music-item-play-ico"}
        />
      )}
    </>
  );

  if (list !== "favorites") {
    return (
      <button type="button" className={className} onClick={onPlay} title={title}>
        {content}
      </button>
    );
  }
  // A favorite row holds its own remove button, so the row itself cannot be a <button>.
  return (
    <div
      role="button"
      tabIndex={0}
      className={className}
      onClick={onPlay}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPlay();
        }
      }}
      title={title}
    >
      {content}
      <button
        type="button"
        className="music-fav-remove"
        title="Remove from favorites"
        aria-label={`Remove ${item.title} from favorites`}
        onClick={(e) => {
          e.stopPropagation();
          onRemove?.();
        }}
      >
        <Heart size={11} fill="currentColor" />
      </button>
    </div>
  );
};
