/**
 * Pure helpers for the "make a playlist from my top songs" fork feature.
 * No database / Spotify imports here so the range, naming and track
 * selection logic can be fixture-tested without Mongo or the network.
 */

export type TopPlaylistRange =
  | "lastMonth"
  | "last6Months"
  | "allTime"
  | "month";

export const TOP_PLAYLIST_TRACK_LIMIT = 50;

/** Spotify ids are 22 base62 characters; anything else can never be added. */
export const SPOTIFY_ID_PATTERN = /^[0-9A-Za-z]{22}$/;

export interface ResolvedTopPlaylistRange {
  range: TopPlaylistRange;
  /** Stable per-user mapping key, e.g. "lastMonth" or "month:2026-12". */
  rangeKey: string;
  /** "YYYY-MM" when range === "month", otherwise null. */
  month: string | null;
  /** Playlist name, e.g. "YourSpotify Top — December 2026". */
  name: string;
  /** Human label for messages/descriptions, e.g. "the last 30 days (…)". */
  label: string;
  /**
   * Inclusive-ish play window for rolling/all-time ranges. For a specific
   * month these are the calendar month's first/last instants in UTC and
   * are display-only: the aggregation matches on the calendar month in
   * the user's timezone instead (see queries/topPlaylist).
   */
  start: Date | null;
  end: Date;
  monthYear: { year: number; month: number } | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

const formatDay = (date: Date, timezone: string) =>
  date.toLocaleDateString("en-GB", {
    timeZone: timezone,
    day: "numeric",
    month: "long",
    year: "numeric",
  });

const monthName = (year: number, month: number) =>
  new Date(Date.UTC(year, month - 1, 1)).toLocaleDateString("en-GB", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  });

/**
 * Resolve a requested range against `now`.
 *
 * - lastMonth: rolling last 30 days
 * - last6Months: rolling last 182 days
 * - allTime: every recorded play up to now
 * - month: one calendar month ("YYYY-MM") in the user's timezone
 *
 * Throws on a malformed/out-of-bounds month; the route validates first
 * and turns that into a 400, so reaching the throw is a programming error.
 */
export function resolveTopPlaylistRange(
  range: TopPlaylistRange,
  month: string | undefined,
  now: Date,
  timezone: string,
): ResolvedTopPlaylistRange {
  if (range === "month") {
    const match = month?.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
    if (!match) {
      throw new Error(`Invalid month for top playlist: ${month}`);
    }
    const year = Number(match[1]);
    const monthNumber = Number(match[2]);
    if (year < 2000 || year > 2100) {
      throw new Error(`Month out of bounds for top playlist: ${month}`);
    }
    const label = monthName(year, monthNumber);
    return {
      range,
      rangeKey: `month:${month}`,
      month: month!,
      name: `YourSpotify Top — ${label}`,
      label,
      start: new Date(Date.UTC(year, monthNumber - 1, 1)),
      // Last instant of the month (UTC, display only).
      end: new Date(Date.UTC(year, monthNumber, 1) - 1),
      monthYear: { year, month: monthNumber },
    };
  }

  if (range === "allTime") {
    return {
      range,
      rangeKey: "allTime",
      month: null,
      name: "YourSpotify Top — All Time",
      label: `all time (up to ${formatDay(now, timezone)})`,
      start: null,
      end: now,
      monthYear: null,
    };
  }

  const days = range === "lastMonth" ? 30 : 182;
  const start = new Date(now.getTime() - days * DAY_MS);
  return {
    range,
    rangeKey: range,
    month: null,
    name:
      range === "lastMonth"
        ? "YourSpotify Top — Last Month"
        : "YourSpotify Top — Last 6 Months",
    label: `the last ${days} days (${formatDay(start, timezone)} – ${formatDay(now, timezone)})`,
    start,
    end: now,
    monthYear: null,
  };
}

export function topPlaylistDescription(
  resolved: ResolvedTopPlaylistRange,
  trackCount: number,
  now: Date,
  timezone: string,
): string {
  return `Top ${trackCount} tracks by plays in YourSpotify for ${resolved.label}. Updated ${formatDay(now, timezone)}.`;
}

export interface TopTrackRow {
  id: string;
  count: number;
}

/**
 * Pick up to `limit` valid track ids from ranked rows (most played
 * first). Invalid ids (not 22-char base62) are skipped and reported;
 * selection keeps scanning past them so the playlist still fills to
 * `limit` when enough valid tracks exist. Rows beyond the point where
 * `limit` valid ids were found are not examined, so `skippedIds` only
 * counts invalid ids that would otherwise have made the cut.
 */
export function selectTopTrackIds(
  rows: TopTrackRow[],
  limit: number = TOP_PLAYLIST_TRACK_LIMIT,
): { ids: string[]; skippedIds: string[] } {
  const ids: string[] = [];
  const skippedIds: string[] = [];
  for (const row of rows) {
    if (ids.length >= limit) {
      break;
    }
    if (SPOTIFY_ID_PATTERN.test(row.id)) {
      ids.push(row.id);
    } else {
      skippedIds.push(row.id);
    }
  }
  return { ids, skippedIds };
}

export const spotifyTrackUris = (ids: string[]) =>
  ids.map((id) => `spotify:track:${id}`);
