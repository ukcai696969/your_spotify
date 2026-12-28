import { Link } from "react-router-dom";

import Text from "../../components/Text";
import { DisplayArtist, DisplayTrack } from "./featureApi";

import s from "./shared.module.css";

export function TrackList({
  tracks,
  emptyText = "Nothing here yet.",
}: {
  tracks: DisplayTrack[];
  emptyText?: string;
}) {
  if (tracks.length === 0) return <Text size="normal">{emptyText}</Text>;
  return (
    <ol className={s.list}>
      {tracks.map((track, i) => (
        <li key={track.key} className={s.row}>
          <span className={s.rank}>{i + 1}</span>
          {track.image && (
            <img className={s.thumb} src={track.image} alt="" loading="lazy" />
          )}
          <div className={s.rowText}>
            <div className={s.rowName}>
              {track.id ? (
                <Link to={`/song/${track.id}`} style={{ color: "inherit" }}>
                  {track.name}
                </Link>
              ) : (
                track.name
              )}
            </div>
            <div className={s.rowSub}>
              {track.artist}
              {track.album ? ` · ${track.album}` : ""}
            </div>
          </div>
          {track.detail && <div className={s.rowMeta}>{track.detail}</div>}
        </li>
      ))}
    </ol>
  );
}

export function ArtistList({
  artists,
  emptyText = "Nothing here yet.",
}: {
  artists: DisplayArtist[];
  emptyText?: string;
}) {
  if (artists.length === 0) return <Text size="normal">{emptyText}</Text>;
  return (
    <ol className={s.list}>
      {artists.map((artist, i) => (
        <li key={artist.key} className={s.row}>
          <span className={s.rank}>{i + 1}</span>
          {artist.image && (
            <img
              className={`${s.thumb} ${s.thumbRound}`}
              src={artist.image}
              alt=""
              loading="lazy"
            />
          )}
          <div className={s.rowText}>
            <div className={s.rowName}>
              {artist.id ? (
                <Link to={`/artist/${artist.id}`} style={{ color: "inherit" }}>
                  {artist.name}
                </Link>
              ) : (
                artist.name
              )}
            </div>
            {artist.genres.length > 0 && (
              <div className={s.rowSub}>
                {artist.genres.slice(0, 3).join(", ")}
              </div>
            )}
          </div>
          {artist.count !== undefined && (
            <div className={s.rowMeta}>
              {artist.count} {artist.count === 1 ? "play" : "plays"}
            </div>
          )}
        </li>
      ))}
    </ol>
  );
}
