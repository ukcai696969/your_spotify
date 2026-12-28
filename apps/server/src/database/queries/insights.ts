import { PipelineStage, Types } from "mongoose";

import {
  addDaysToDateString,
  dateStringInTimezone,
  diffDateStrings,
  resolveTimezone,
} from "../../tools/timezone";
import { InfosModel } from "../Models";
import { User } from "../schemas/user";
import { getLongestListeningSession } from "./stats";
import { basicMatch, getGroupByDateProjection } from "./statsTools";

/**
 * Aggregations for the fork's insight features (streaks/calendar,
 * on-repeat, forgotten favourites, monthly wrapped, Discord recap).
 *
 * Everything reads the denormalized `infos` collection the same way the
 * existing stats queries do: owner + not blacklisted, durations from
 * `durationMs` (full track length, as elsewhere in the app).
 */

export interface TrackSummary {
  id: string;
  name: string;
  uri: string | null;
  durationMs: number | null;
  artists: { id: string; name: string }[];
  album: {
    id: string;
    name: string;
    images: { url: string; width?: number; height?: number }[];
  } | null;
  externalUrl: string | null;
}

export interface ArtistSummary {
  id: string;
  name: string;
  images: { url: string; width?: number; height?: number }[];
  genres: string[];
  externalUrl: string | null;
}

export interface TrackPlayStats {
  track: TrackSummary;
  count: number;
  durationMs: number;
  minutes: number;
  firstPlayedAt: string | null;
  lastPlayedAt: string | null;
}

export interface ArtistPlayStats {
  artist: ArtistSummary;
  count: number;
  durationMs: number;
  minutes: number;
  uniqueTracks: number;
}

const minutesOf = (durationMs: number) =>
  Math.round((durationMs / 60000) * 10) / 10;

const ownerMatch = (userId: Types.ObjectId) => ({
  $match: { owner: userId, blacklistedBy: { $exists: 0 } },
});

/**
 * Join the grouped track id (`_id`) to its track/album/artist documents.
 * Expects rows shaped { _id: trackId, count, durationMs, ... } and adds
 * `track`, `album`, `artistDocs`. Lookups preserve the incoming sort.
 */
const lookupTrackDetails: PipelineStage[] = [
  {
    $lookup: {
      from: "tracks",
      localField: "_id",
      foreignField: "id",
      as: "track",
    },
  },
  { $unwind: { path: "$track", preserveNullAndEmptyArrays: true } },
  {
    $lookup: {
      from: "albums",
      localField: "track.album",
      foreignField: "id",
      as: "album",
    },
  },
  { $unwind: { path: "$album", preserveNullAndEmptyArrays: true } },
  {
    $lookup: {
      from: "artists",
      localField: "track.artists",
      foreignField: "id",
      as: "artistDocs",
    },
  },
];

function toTrackSummary(row: any): TrackSummary {
  const track = row.track ?? {};
  const artistDocs: any[] = row.artistDocs ?? [];
  const byId = new Map(artistDocs.map((artist) => [artist.id, artist]));
  const artistIds: string[] = track.artists ?? [];
  return {
    id: track.id ?? row._id,
    name: track.name ?? "Unknown track",
    uri: track.uri ?? null,
    durationMs: track.duration_ms ?? null,
    artists: artistIds
      .map((id) => byId.get(id))
      .filter(Boolean)
      .map((artist) => ({ id: artist.id, name: artist.name })),
    album: row.album
      ? {
          id: row.album.id,
          name: row.album.name,
          images: row.album.images ?? [],
        }
      : null,
    externalUrl: track.external_urls?.spotify ?? null,
  };
}

function toArtistSummary(artist: any, fallbackId: string): ArtistSummary {
  return {
    id: artist?.id ?? fallbackId,
    name: artist?.name ?? "Unknown artist",
    images: artist?.images ?? [],
    genres: artist?.genres ?? [],
    externalUrl: artist?.external_urls?.spotify ?? null,
  };
}

function toTrackPlayStats(row: any): TrackPlayStats {
  return {
    track: toTrackSummary(row),
    count: row.count,
    durationMs: row.durationMs,
    minutes: minutesOf(row.durationMs),
    firstPlayedAt: row.firstPlayedAt
      ? new Date(row.firstPlayedAt).toISOString()
      : null,
    lastPlayedAt: row.lastPlayedAt
      ? new Date(row.lastPlayedAt).toISOString()
      : null,
  };
}

/** Top tracks by play count in [start, end). */
export async function getTopTracksInRange(
  user: User,
  start: Date,
  end: Date,
  limit: number,
): Promise<TrackPlayStats[]> {
  const rows = await InfosModel.aggregate([
    ...basicMatch(user._id, start, end),
    {
      $group: {
        _id: "$id",
        count: { $sum: 1 },
        durationMs: { $sum: "$durationMs" },
        firstPlayedAt: { $min: "$played_at" },
        lastPlayedAt: { $max: "$played_at" },
      },
    },
    { $sort: { count: -1, durationMs: -1, _id: 1 } },
    { $limit: limit },
    ...lookupTrackDetails,
  ]);
  return rows.map(toTrackPlayStats);
}

/** Top primary artists by play count in [start, end). */
export async function getTopArtistsInRange(
  user: User,
  start: Date,
  end: Date,
  limit: number,
): Promise<ArtistPlayStats[]> {
  const rows = await InfosModel.aggregate([
    ...basicMatch(user._id, start, end),
    {
      $group: {
        _id: "$primaryArtistId",
        count: { $sum: 1 },
        durationMs: { $sum: "$durationMs" },
        trackIds: { $addToSet: "$id" },
      },
    },
    { $sort: { count: -1, durationMs: -1, _id: 1 } },
    { $limit: limit },
    {
      $lookup: {
        from: "artists",
        localField: "_id",
        foreignField: "id",
        as: "artist",
      },
    },
    { $unwind: { path: "$artist", preserveNullAndEmptyArrays: true } },
  ]);
  return rows.map((row: any) => ({
    artist: toArtistSummary(row.artist, row._id),
    count: row.count,
    durationMs: row.durationMs,
    minutes: minutesOf(row.durationMs),
    uniqueTracks: row.trackIds?.length ?? 0,
  }));
}

export interface RangeTotals {
  count: number;
  durationMs: number;
  minutes: number;
  uniqueTracks: number;
  uniqueArtists: number;
}

export async function getTotalsInRange(
  user: User,
  start: Date,
  end: Date,
): Promise<RangeTotals> {
  const [row] = await InfosModel.aggregate([
    ...basicMatch(user._id, start, end),
    {
      $group: {
        _id: null,
        count: { $sum: 1 },
        durationMs: { $sum: "$durationMs" },
        trackIds: { $addToSet: "$id" },
        artistIds: { $addToSet: "$primaryArtistId" },
      },
    },
  ]);
  const durationMs = row?.durationMs ?? 0;
  return {
    count: row?.count ?? 0,
    durationMs,
    minutes: minutesOf(durationMs),
    uniqueTracks: row?.trackIds?.length ?? 0,
    uniqueArtists: row?.artistIds?.length ?? 0,
  };
}

/** Per-track play counts in [start, end), keyed by track id. */
export async function getTrackCountsInRange(
  user: User,
  start: Date,
  end: Date,
): Promise<Map<string, number>> {
  const rows = await InfosModel.aggregate([
    ...basicMatch(user._id, start, end),
    { $group: { _id: "$id", count: { $sum: 1 } } },
  ]);
  return new Map(rows.map((row: any) => [row._id as string, row.count]));
}

export async function getTrackSummariesByIds(
  trackIds: string[],
): Promise<Map<string, TrackSummary>> {
  if (trackIds.length === 0) {
    return new Map();
  }
  const rows = await InfosModel.aggregate([
    { $match: { id: { $in: trackIds } } },
    { $group: { _id: "$id" } },
    ...lookupTrackDetails,
  ]);
  return new Map(rows.map((row: any) => [row._id, toTrackSummary(row)]));
}

// ---------------------------------------------------------------- streaks

export interface DayActivity {
  date: string; // YYYY-MM-DD in the user's timezone
  count: number;
  durationMs: number;
  minutes: number;
}

export interface Streak {
  days: number;
  startDate: string | null;
  endDate: string | null;
}

/**
 * Current/longest streak from a sorted list of active calendar dates.
 * The current streak may end today or yesterday (today is not over yet,
 * so a quiet morning does not break it).
 */
export function computeStreaks(
  activeDates: string[],
  today: string,
): { current: Streak; longest: Streak } {
  const empty: Streak = { days: 0, startDate: null, endDate: null };
  if (activeDates.length === 0) {
    return { current: empty, longest: empty };
  }
  let longest: Streak = empty;
  let runStart = activeDates[0]!;
  let runLength = 1;
  const closeRun = (endDate: string) => {
    if (runLength > longest.days) {
      longest = { days: runLength, startDate: runStart, endDate };
    }
  };
  for (let i = 1; i < activeDates.length; i += 1) {
    const previous = activeDates[i - 1]!;
    const current = activeDates[i]!;
    if (diffDateStrings(previous, current) === 1) {
      runLength += 1;
    } else {
      closeRun(previous);
      runStart = current;
      runLength = 1;
    }
  }
  closeRun(activeDates[activeDates.length - 1]!);

  const last = activeDates[activeDates.length - 1]!;
  const gapFromToday = diffDateStrings(last, today);
  let current: Streak = empty;
  if (gapFromToday === 0 || gapFromToday === 1) {
    // Walk backwards from the last active day while days are consecutive.
    let length = 1;
    for (let i = activeDates.length - 1; i > 0; i -= 1) {
      if (diffDateStrings(activeDates[i - 1]!, activeDates[i]!) === 1) {
        length += 1;
      } else {
        break;
      }
    }
    current = {
      days: length,
      startDate: addDaysToDateString(last, -(length - 1)),
      endDate: last,
    };
  }
  return { current, longest };
}

export async function getStreaksAndCalendar(
  user: User,
  start: Date,
  end: Date,
) {
  const timezone = resolveTimezone(user);

  // All active days up to `end`, so streaks are not truncated by the
  // requested calendar range.
  const dayRows: DayActivity[] = (
    await InfosModel.aggregate([
      {
        $match: {
          owner: user._id,
          blacklistedBy: { $exists: 0 },
          played_at: { $lt: end },
        },
      },
      {
        $group: {
          _id: {
            $dateToString: { format: "%Y-%m-%d", date: "$played_at", timezone },
          },
          count: { $sum: 1 },
          durationMs: { $sum: "$durationMs" },
        },
      },
      { $sort: { _id: 1 } },
    ])
  ).map((row: any) => ({
    date: row._id,
    count: row.count,
    durationMs: row.durationMs,
    minutes: minutesOf(row.durationMs),
  }));

  const today = dateStringInTimezone(new Date(), timezone);
  const { current, longest } = computeStreaks(
    dayRows.map((day) => day.date),
    today,
  );

  // Zero-filled calendar for every timezone date touched by [start, end).
  const startDate = dateStringInTimezone(start, timezone);
  const endDate = dateStringInTimezone(new Date(end.getTime() - 1), timezone);
  const byDate = new Map(dayRows.map((day) => [day.date, day]));
  const days: DayActivity[] = [];
  for (
    let date = startDate;
    diffDateStrings(date, endDate) >= 0;
    date = addDaysToDateString(date, 1)
  ) {
    days.push(
      byDate.get(date) ?? { date, count: 0, durationMs: 0, minutes: 0 },
    );
  }

  // Totals, most-listened hour and longest session are independent
  // range scans; run them concurrently instead of sequentially.
  const [totals, hourRows, sessions] = await Promise.all([
    getTotalsInRange(user, start, end),
    InfosModel.aggregate([
      ...basicMatch(user._id, start, end),
      {
        $project: {
          hour: getGroupByDateProjection(timezone).hour,
          durationMs: 1,
        },
      },
      {
        $group: {
          _id: "$hour",
          count: { $sum: 1 },
          durationMs: { $sum: "$durationMs" },
        },
      },
      { $sort: { count: -1, durationMs: -1, _id: 1 } },
      { $limit: 1 },
    ]),
    // Longest session within the range, reusing the existing
    // sessionizer (10-minute gap threshold).
    getLongestListeningSession(user._id.toString(), start, end),
  ]);
  const activeDays = days.filter((day) => day.count > 0).length;

  const mostListenedHour = hourRows[0]
    ? {
        hour: hourRows[0]._id as number,
        count: hourRows[0].count as number,
        durationMs: hourRows[0].durationMs as number,
        minutes: minutesOf(hourRows[0].durationMs),
      }
    : null;

  // The sessionizer's sessionLength spans first->last played_at;
  // add the final track's length for the true duration.
  let longestSession: {
    durationMs: number;
    minutes: number;
    trackCount: number;
    start: string;
    end: string;
  } | null = null;
  const session = sessions[0];
  if (session) {
    const entries: any[] = session.distanceToLast?.distance ?? [];
    const infos = entries.map((entry) => entry.info).filter(Boolean);
    if (infos.length > 0) {
      const first = infos.reduce((a, b) =>
        new Date(a.played_at) <= new Date(b.played_at) ? a : b,
      );
      const last = infos.reduce((a, b) =>
        new Date(a.played_at) >= new Date(b.played_at) ? a : b,
      );
      const startMs = new Date(first.played_at).getTime();
      const endMs = new Date(last.played_at).getTime() + (last.durationMs ?? 0);
      longestSession = {
        durationMs: endMs - startMs,
        minutes: minutesOf(endMs - startMs),
        trackCount: infos.length,
        start: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
      };
    }
  }

  return {
    range: { start: start.toISOString(), end: end.toISOString(), timezone },
    days,
    currentStreak: current,
    longestStreak: longest,
    longestSession,
    mostListenedHour,
    totals: { ...totals, activeDays },
  };
}

// ------------------------------------------------- on-repeat / forgotten

export async function getOnRepeat(user: User, days: number, limit: number) {
  const end = new Date();
  const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);
  const tracks = await getTopTracksInRange(user, start, end, limit);
  return {
    range: { start: start.toISOString(), end: end.toISOString(), days },
    tracks,
  };
}

export interface ForgottenFavourite extends TrackPlayStats {
  daysSinceLastPlayed: number;
}

export async function getForgottenFavourites(
  user: User,
  options: { limit: number; minPlays: number; notPlayedDays: number },
): Promise<{
  thresholds: { minPlays: number; notPlayedDays: number; cutoff: string };
  tracks: ForgottenFavourite[];
}> {
  const now = new Date();
  const cutoff = new Date(
    now.getTime() - options.notPlayedDays * 24 * 60 * 60 * 1000,
  );
  const rows = await InfosModel.aggregate([
    ownerMatch(user._id),
    {
      $group: {
        _id: "$id",
        count: { $sum: 1 },
        durationMs: { $sum: "$durationMs" },
        firstPlayedAt: { $min: "$played_at" },
        lastPlayedAt: { $max: "$played_at" },
      },
    },
    {
      $match: {
        count: { $gte: options.minPlays },
        lastPlayedAt: { $lt: cutoff },
      },
    },
    { $sort: { count: -1, lastPlayedAt: 1, _id: 1 } },
    { $limit: options.limit },
    ...lookupTrackDetails,
  ]);
  return {
    thresholds: {
      minPlays: options.minPlays,
      notPlayedDays: options.notPlayedDays,
      cutoff: cutoff.toISOString(),
    },
    tracks: rows.map((row: any) => {
      const stats = toTrackPlayStats(row);
      return {
        ...stats,
        daysSinceLastPlayed: Math.floor(
          (now.getTime() - new Date(row.lastPlayedAt).getTime()) /
            (24 * 60 * 60 * 1000),
        ),
      };
    }),
  };
}

// ------------------------------------------------------- monthly wrapped

export async function getMonthlyWrapped(
  user: User,
  year: number,
  month: number,
  limit: number,
) {
  const timezone = resolveTimezone(user);
  const projection = getGroupByDateProjection(timezone);
  // Match on the calendar month in the user's timezone rather than
  // converting month boundaries to UTC instants. The coarse
  // played_at bound (+/- 2 days, more than any timezone offset) is a
  // superset of that month, so results are unchanged, but it lets
  // the owner+played_at index narrow each of the five aggregations
  // below to ~one month instead of projecting year/month over the
  // user's entire history.
  const dayMs = 24 * 60 * 60 * 1000;
  const monthMatch: PipelineStage[] = [
    {
      $match: {
        owner: user._id,
        blacklistedBy: { $exists: 0 },
        played_at: {
          $gte: new Date(Date.UTC(year, month - 1, 1) - 2 * dayMs),
          $lt: new Date(Date.UTC(year, month, 1) + 2 * dayMs),
        },
      },
    },
    {
      $project: {
        year: projection.year,
        month: projection.month,
        day: projection.day,
        hour: projection.hour,
        id: 1,
        primaryArtistId: 1,
        durationMs: 1,
        played_at: 1,
      },
    },
    { $match: { year, month } },
  ];

  const [trackRows, artistRows, genreRows, totalRows, hourRows] =
    await Promise.all([
      InfosModel.aggregate([
        ...monthMatch,
        {
          $group: {
            _id: "$id",
            count: { $sum: 1 },
            durationMs: { $sum: "$durationMs" },
            firstPlayedAt: { $min: "$played_at" },
            lastPlayedAt: { $max: "$played_at" },
          },
        },
        { $sort: { count: -1, durationMs: -1, _id: 1 } },
        { $limit: limit },
        ...lookupTrackDetails,
      ]),
      InfosModel.aggregate([
        ...monthMatch,
        {
          $group: {
            _id: "$primaryArtistId",
            count: { $sum: 1 },
            durationMs: { $sum: "$durationMs" },
            trackIds: { $addToSet: "$id" },
          },
        },
        { $sort: { count: -1, durationMs: -1, _id: 1 } },
        { $limit: limit },
        {
          $lookup: {
            from: "artists",
            localField: "_id",
            foreignField: "id",
            as: "artist",
          },
        },
        { $unwind: { path: "$artist", preserveNullAndEmptyArrays: true } },
      ]),
      // A play counts once towards each genre of its primary artist.
      // Artists Spotify has no genres for simply do not contribute.
      InfosModel.aggregate([
        ...monthMatch,
        {
          $group: {
            _id: "$primaryArtistId",
            count: { $sum: 1 },
            durationMs: { $sum: "$durationMs" },
          },
        },
        {
          $lookup: {
            from: "artists",
            localField: "_id",
            foreignField: "id",
            as: "artist",
          },
        },
        { $unwind: { path: "$artist", preserveNullAndEmptyArrays: true } },
        { $unwind: "$artist.genres" },
        {
          $group: {
            _id: "$artist.genres",
            count: { $sum: "$count" },
            durationMs: { $sum: "$durationMs" },
          },
        },
        { $sort: { count: -1, durationMs: -1, _id: 1 } },
        { $limit: limit },
      ]),
      InfosModel.aggregate([
        ...monthMatch,
        {
          $group: {
            _id: null,
            count: { $sum: 1 },
            durationMs: { $sum: "$durationMs" },
            trackIds: { $addToSet: "$id" },
            artistIds: { $addToSet: "$primaryArtistId" },
            days: { $addToSet: "$day" },
          },
        },
      ]),
      InfosModel.aggregate([
        ...monthMatch,
        {
          $group: {
            _id: "$hour",
            count: { $sum: 1 },
            durationMs: { $sum: "$durationMs" },
          },
        },
        { $sort: { count: -1, durationMs: -1, _id: 1 } },
        { $limit: 1 },
      ]),
    ]);

  const total = totalRows[0];
  const topGenres = genreRows.map((row: any) => ({
    genre: row._id as string,
    count: row.count as number,
    durationMs: row.durationMs as number,
    minutes: minutesOf(row.durationMs),
  }));

  return {
    year,
    month,
    timezone,
    totals: {
      count: total?.count ?? 0,
      durationMs: total?.durationMs ?? 0,
      minutes: minutesOf(total?.durationMs ?? 0),
      uniqueTracks: total?.trackIds?.length ?? 0,
      uniqueArtists: total?.artistIds?.length ?? 0,
      activeDays: total?.days?.length ?? 0,
    },
    topTracks: trackRows.map(toTrackPlayStats),
    topArtists: artistRows.map(
      (row: any): ArtistPlayStats => ({
        artist: toArtistSummary(row.artist, row._id),
        count: row.count,
        durationMs: row.durationMs,
        minutes: minutesOf(row.durationMs),
        uniqueTracks: row.trackIds?.length ?? 0,
      }),
    ),
    topGenres,
    topGenre: topGenres[0] ?? null,
    mostListenedHour: hourRows[0]
      ? {
          hour: hourRows[0]._id as number,
          count: hourRows[0].count as number,
          durationMs: hourRows[0].durationMs as number,
          minutes: minutesOf(hourRows[0].durationMs),
        }
      : null,
  };
}
