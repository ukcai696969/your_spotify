import { createHash } from "crypto";

import type { Album } from "../database/schemas/album";
import type { Artist } from "../database/schemas/artist";
import type { Track } from "../database/schemas/track";

/**
 * File-first Extended-history import placeholders ("synthetic" docs).
 *
 * The Extended streaming history file already carries the real Spotify
 * track id (in the URI), track name, album artist name and album name
 * for every play, so importing it needs ZERO Spotify calls: plays are
 * stored immediately against synthetic album/artist documents derived
 * deterministically from those names, and a background worker enriches
 * the tracks with real Spotify metadata later (see enrichment.ts).
 * A 429 / quota limit can therefore never stall or fail the import.
 *
 * This module is pure (no DB, no network) so the parse/validation/dedupe
 * logic can be exercised by a fixture script without Mongo or Spotify.
 */

export const SYNTHETIC_ARTIST_PREFIX = "import1-artist-";
export const SYNTHETIC_ALBUM_PREFIX = "import1-album-";

/** Plays shorter than this are skipped, as before this change. */
export const MIN_PLAYED_MS = 30 * 1000;

/** No single play can credibly exceed a day; longer values are capped. */
export const MAX_PLAYED_MS = 24 * 60 * 60 * 1000;

/**
 * Timestamp sanity window for imported rows. Spotify did not exist
 * before the mid-2000s, and a play cannot be in the future beyond a
 * small clock-skew allowance (the export is generated after the plays
 * it contains). Rows outside this window are corrupt/fabricated and
 * are skipped rather than poisoning first-listened dates and charts.
 */
export const MIN_PLAYED_AT_MS = Date.UTC(2005, 0, 1);
export const MAX_FUTURE_SKEW_MS = 24 * 60 * 60 * 1000;

/** Fallback names used when the file row carries no metadata names. */
export const UNKNOWN_TRACK_NAME = "Unknown track";
export const UNKNOWN_ARTIST_NAME = "Unknown artist";
export const UNKNOWN_ALBUM_NAME = "Unknown album";

/**
 * Synthetic artist names that are shared placeholders for many
 * unrelated real artists ("Various Artists" compilations, rows with
 * no artist name). Blacklist entries for these must never be migrated
 * onto whichever real primary artist happens to enrich first.
 */
export const SHARED_PLACEHOLDER_ARTIST_NAMES = new Set([
  "various artists",
  normaliseName(UNKNOWN_ARTIST_NAME),
]);

/**
 * Strict Spotify track URI: exactly `spotify:track:` + a 22-char base62
 * id. Anything else (episode/local URIs, truncated or poison ids,
 * URLs) is rejected here instead of being sent to Spotify later, where
 * one bad id could 400 a whole enrichment batch.
 */
const SPOTIFY_TRACK_URI = /^spotify:track:([0-9A-Za-z]{22})$/;

export function parseSpotifyTrackUri(
  uri: string | null | undefined,
): string | null {
  if (!uri) {
    return null;
  }
  const match = SPOTIFY_TRACK_URI.exec(uri.trim());
  return match?.[1] ?? null;
}

export function isSpotifyTrackId(id: string): boolean {
  return /^[0-9A-Za-z]{22}$/.test(id);
}

/** Spotify ids (track/artist/album) are all 22-char base62. */
export const isSpotifyId = isSpotifyTrackId;

/**
 * Normalise a name for synthetic-id hashing: trim, collapse whitespace,
 * lowercase, strip diacritics. "Beyoncé", " beyonce " and "BEYONCE"
 * therefore share one synthetic artist instead of three.
 */
export function normaliseName(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

export function syntheticArtistId(artistName: string): string {
  return `${SYNTHETIC_ARTIST_PREFIX}${sha256(normaliseName(artistName))}`;
}

export function syntheticAlbumId(
  artistName: string,
  albumName: string,
): string {
  // Newline separator so ("ab", "c") and ("a", "bc") cannot collide.
  return `${SYNTHETIC_ALBUM_PREFIX}${sha256(
    `${normaliseName(artistName)}\n${normaliseName(albumName)}`,
  )}`;
}

export function isSyntheticArtistId(id: string): boolean {
  return id.startsWith(SYNTHETIC_ARTIST_PREFIX);
}

export function isSyntheticAlbumId(id: string): boolean {
  return id.startsWith(SYNTHETIC_ALBUM_PREFIX);
}

/** One row of an Extended streaming history file (fields we use). */
export interface ExtendedHistoryItem {
  ts: string;
  ms_played: number;
  spotify_track_uri?: string | null;
  master_metadata_track_name?: string | null;
  master_metadata_album_artist_name?: string | null;
  master_metadata_album_album_name?: string | null;
}

export interface SyntheticPlay {
  trackId: string;
  playedAt: Date;
  /** ms_played from the file; becomes the info's durationMs. */
  msPlayed: number;
  track: Track;
  album: Album;
  artist: Artist;
}

const MAX_NAME_LENGTH = 500;

const cleanName = (name: string | null | undefined, fallback: string) => {
  const trimmed = name?.trim().slice(0, MAX_NAME_LENGTH);
  return trimmed ? trimmed : fallback;
};

export const isUnknownName = (
  name: string | null | undefined,
  fallback: string,
) => !name?.trim() || name.trim() === fallback;

/**
 * Build the canonical synthetic documents for one file row, or null if
 * the row is not an importable track play (no/invalid track URI, played
 * < 30s, unparseable timestamp, non-finite ms_played). Missing/null
 * metadata names fall back to "Unknown …" instead of failing the row:
 * the URI alone is enough to enrich the track later.
 *
 * images/genres/copyrights are ALWAYS present (empty arrays): the
 * client joins/maps them unguarded in places, so an absent field
 * crashes pages while an empty array renders the no-data fallback.
 */
export function buildSyntheticPlay(
  item: ExtendedHistoryItem,
): SyntheticPlay | null {
  const trackId = parseSpotifyTrackUri(item.spotify_track_uri);
  if (!trackId) {
    return null;
  }
  if (!Number.isFinite(item.ms_played)) {
    return null;
  }
  // Integer milliseconds, at least the 30s floor, capped at 24h: a
  // corrupt/fabricated ms_played must not inflate listening-time stats
  // (the play itself still counts, at the cap).
  const msPlayed = Math.min(Math.floor(item.ms_played), MAX_PLAYED_MS);
  if (msPlayed < MIN_PLAYED_MS) {
    return null;
  }
  const playedAt = new Date(item.ts);
  const playedAtMs = playedAt.getTime();
  if (
    Number.isNaN(playedAtMs) ||
    playedAtMs < MIN_PLAYED_AT_MS ||
    playedAtMs > Date.now() + MAX_FUTURE_SKEW_MS
  ) {
    return null;
  }
  const trackName = cleanName(
    item.master_metadata_track_name,
    UNKNOWN_TRACK_NAME,
  );
  const artistName = cleanName(
    item.master_metadata_album_artist_name,
    UNKNOWN_ARTIST_NAME,
  );
  const albumName = cleanName(
    item.master_metadata_album_album_name,
    UNKNOWN_ALBUM_NAME,
  );
  const artistId = syntheticArtistId(artistName);
  const albumId = syntheticAlbumId(artistName, albumName);

  const artist: Artist = {
    external_urls: {},
    genres: [],
    href: "",
    id: artistId,
    images: [],
    name: artistName,
    type: "artist",
    uri: "",
    synthetic: true,
  };
  const album: Album = {
    album_type: "album",
    artists: [artistId],
    copyrights: [],
    external_urls: {},
    genres: [],
    href: "",
    id: albumId,
    images: [],
    name: albumName,
    // Unknown until enrichment. Empty (not a fake year) so the
    // release-year aggregation can filter it out numerically.
    release_date: "",
    release_date_precision: "",
    type: "album",
    uri: "",
    synthetic: true,
  };
  const track: Track = {
    album: albumId,
    artists: [artistId],
    disc_number: 0,
    // Best file-side estimate of the real duration; collapsed across
    // plays with max() by collapseSyntheticPlays. Replaced by the real
    // duration_ms on enrichment (infos' durationMs is never rewritten).
    duration_ms: msPlayed,
    explicit: false,
    external_urls: { spotify: `https://open.spotify.com/track/${trackId}` },
    href: `https://api.spotify.com/v1/tracks/${trackId}`,
    id: trackId,
    is_local: false,
    name: trackName,
    preview_url: "",
    track_number: 0,
    type: "track",
    uri: `spotify:track:${trackId}`,
    synthetic: true,
  };
  return { trackId, playedAt, msPlayed, track, album, artist };
}

export interface CollapsedSyntheticTrack {
  track: Track;
  album: Album;
  artist: Artist;
  /** max(ms_played) across this batch's plays of the track. */
  maxMsPlayed: number;
}

const completenessScore = (play: {
  track: Track;
  album: Album;
  artist: Artist;
}) =>
  (isUnknownName(play.track.name, UNKNOWN_TRACK_NAME) ? 0 : 1) +
  (isUnknownName(play.artist.name, UNKNOWN_ARTIST_NAME) ? 0 : 1) +
  (isUnknownName(play.album.name, UNKNOWN_ALBUM_NAME) ? 0 : 1);

/**
 * Collapse a batch of plays to one canonical synthetic track/album/
 * artist per track id. The first play's metadata wins for the batch
 * (later plays of the same track can carry album-name variants),
 * except that a later play with strictly more real (non-"Unknown …")
 * names upgrades the placeholder docs wholesale — the synthetic
 * artist/album ids are derived from those names, so the linkage must
 * move with them. Duration is max(ms_played) across the batch.
 */
export function collapseSyntheticPlays(
  plays: SyntheticPlay[],
): Map<string, CollapsedSyntheticTrack> {
  const byTrack = new Map<string, CollapsedSyntheticTrack>();
  for (const play of plays) {
    const existing = byTrack.get(play.trackId);
    if (!existing) {
      byTrack.set(play.trackId, {
        track: { ...play.track },
        album: play.album,
        artist: play.artist,
        maxMsPlayed: play.msPlayed,
      });
      continue;
    }
    existing.maxMsPlayed = Math.max(existing.maxMsPlayed, play.msPlayed);
    if (completenessScore(play) > completenessScore(existing)) {
      existing.track = { ...play.track };
      existing.album = play.album;
      existing.artist = play.artist;
    }
    existing.track.duration_ms = existing.maxMsPlayed;
  }
  return byTrack;
}

/**
 * Dedupe candidate plays: drop a candidate when a stored play of the
 * same track exists within the window (`alreadyStored`, from the
 * batched DB query) or when an earlier accepted candidate in this same
 * batch is within the window. Returns the accepted indices, in order.
 * This is what makes re-import / resume safe: plays that already
 * landed are dropped instead of duplicated.
 */
export function acceptedPlayIndices(
  candidates: { trackId: string; playedAtMs: number }[],
  alreadyStored: boolean[],
  windowMs = 60 * 1000,
): number[] {
  const accepted: number[] = [];
  const acceptedByTrack = new Map<string, number[]>();
  candidates.forEach((candidate, index) => {
    if (alreadyStored[index]) {
      return;
    }
    const times = acceptedByTrack.get(candidate.trackId) ?? [];
    // Strictly inside the window, matching the DB dedupe query
    // (getCloseTrackIds uses $gt/$lt): a play exactly windowMs from a
    // stored/accepted one is a different play in both checks.
    if (times.some((t) => Math.abs(t - candidate.playedAtMs) < windowMs)) {
      return;
    }
    times.push(candidate.playedAtMs);
    acceptedByTrack.set(candidate.trackId, times);
    accepted.push(index);
  });
  return accepted;
}
