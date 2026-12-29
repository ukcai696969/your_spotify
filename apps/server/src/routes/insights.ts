import { Router } from "express";
import { z } from "zod";

import {
  getForgottenFavourites,
  getMonthlyWrapped,
  getOnRepeat,
  getStreaksAndCalendar,
} from "../database/queries/insights";
import {
  getTopPlaylistMapping,
  getTopTracksForRange,
  upsertTopPlaylistMapping,
} from "../database/queries/topPlaylist";
import {
  HttpError,
  QueueDeadlineError,
  RateLimitGateError,
} from "../tools/apis/queueHttpClient";
import {
  SpotifyAuthError,
  SpotifyCreatedPlaylist,
  SpotifyTransientTokenError,
} from "../tools/apis/spotifyApi";
import { logger } from "../tools/logger";
import {
  isLoggedOrGuest,
  logged,
  validate,
  withHttpClient,
} from "../tools/middleware";
import { getZonedParts, resolveTimezone } from "../tools/timezone";
import {
  resolveTopPlaylistRange,
  selectTopTrackIds,
  topPlaylistDescription,
} from "../tools/topPlaylist";
import { LoggedRequest, SpotifyRequest } from "../tools/types";
import { toDate, toNumber } from "../tools/zod";

/**
 * Fork insight endpoints, mounted under /spotify alongside the existing
 * stats routes. GETs use the same auth as the other stats routes
 * (logged-in cookie, or a guest public token); playlist creation requires
 * a real login so a shared public token can never write to Spotify.
 */
export const router = Router();

const MAX_RANGE_DAYS = 1826; // ~5 years of calendar days

const streaksSchema = z.object({
  start: z.preprocess(toDate, z.date().optional()),
  end: z.preprocess(toDate, z.date().optional()),
});

router.get("/streaks", isLoggedOrGuest, async (req, res) => {
  const { user } = req as LoggedRequest;
  const { start, end } = validate(req.query, streaksSchema);

  const endDate = end ?? new Date();
  const startDate =
    start ?? new Date(endDate.getTime() - 364 * 24 * 60 * 60 * 1000);
  if (
    Number.isNaN(startDate.getTime()) ||
    Number.isNaN(endDate.getTime()) ||
    startDate >= endDate ||
    endDate.getTime() - startDate.getTime() >
      MAX_RANGE_DAYS * 24 * 60 * 60 * 1000
  ) {
    res
      .status(400)
      .send({
        code: "INVALID_RANGE",
        message: `start must be before end, spanning at most ${MAX_RANGE_DAYS} days`,
      });
    return;
  }

  const result = await getStreaksAndCalendar(user, startDate, endDate);
  res.status(200).send(result);
});

const onRepeatSchema = z.object({
  days: z.preprocess(
    toNumber,
    z.number().int().min(1).max(90).default(7).optional(),
  ),
  limit: z.preprocess(
    toNumber,
    z.number().int().min(1).max(50).default(10).optional(),
  ),
});

router.get("/on-repeat", isLoggedOrGuest, async (req, res) => {
  const { user } = req as LoggedRequest;
  const { days, limit } = validate(req.query, onRepeatSchema);
  const result = await getOnRepeat(user, days ?? 7, limit ?? 10);
  res.status(200).send(result);
});

const forgottenSchema = z.object({
  limit: z.preprocess(
    toNumber,
    z.number().int().min(1).max(100).default(20).optional(),
  ),
  minPlays: z.preprocess(
    toNumber,
    z.number().int().min(1).max(1000).default(5).optional(),
  ),
  notPlayedDays: z.preprocess(
    toNumber,
    z.number().int().min(1).max(3650).default(90).optional(),
  ),
});

const forgottenHandler = async (req: any, res: any) => {
  const { user } = req as LoggedRequest;
  const { limit, minPlays, notPlayedDays } = validate(
    req.query,
    forgottenSchema,
  );
  const result = await getForgottenFavourites(user, {
    limit: limit ?? 20,
    minPlays: minPlays ?? 5,
    notPlayedDays: notPlayedDays ?? 90,
  });
  res.status(200).send(result);
};

router.get("/forgotten-favourites", isLoggedOrGuest, forgottenHandler);
router.get("/forgotten-favorites", isLoggedOrGuest, forgottenHandler);
router.get("/forgotten", isLoggedOrGuest, forgottenHandler);

const wrappedSchema = z.object({
  year: z.preprocess(toNumber, z.number().int().min(2000).max(2100).optional()),
  month: z.preprocess(toNumber, z.number().int().min(1).max(12).optional()),
  limit: z.preprocess(
    toNumber,
    z.number().int().min(1).max(20).default(5).optional(),
  ),
});

const wrappedHandler = async (req: any, res: any) => {
  const { user } = req as LoggedRequest;
  // Accept month=YYYY-MM as well as separate year/month params.
  const query = { ...req.query };
  const monthParam =
    typeof query.month === "string"
      ? query.month.match(/^(\d{4})-(\d{1,2})$/)
      : null;
  if (monthParam) {
    query.year = query.year ?? monthParam[1];
    query.month = monthParam[2];
  }
  const { year, month, limit } = validate(query, wrappedSchema);
  const now = getZonedParts(new Date(), resolveTimezone(user));
  const result = await getMonthlyWrapped(
    user,
    year ?? now.year,
    month ?? now.month,
    limit ?? 5,
  );
  res.status(200).send(result);
};

router.get("/monthly-wrapped", isLoggedOrGuest, wrappedHandler);
router.get("/wrapped", isLoggedOrGuest, wrappedHandler);

const rediscoverSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(100).default(20).optional(),
  minPlays: z.number().int().min(1).max(1000).default(5).optional(),
  notPlayedDays: z.number().int().min(1).max(3650).default(90).optional(),
  public: z.boolean().default(false).optional(),
});

router.post(
  "/rediscover-playlist",
  logged,
  withHttpClient,
  async (req, res) => {
    const { client, user } = req as LoggedRequest & SpotifyRequest;
    const body = validate(req.body ?? {}, rediscoverSchema);

    const { tracks } = await getForgottenFavourites(user, {
      limit: body.limit ?? 20,
      minPlays: body.minPlays ?? 5,
      notPlayedDays: body.notPlayedDays ?? 90,
    });
    if (tracks.length === 0) {
      res
        .status(400)
        .send({
          code: "NO_FORGOTTEN_FAVOURITES",
          message:
            "No tracks match the forgotten-favourites thresholds, so no playlist was created",
        });
      return;
    }

    const name =
      body.name ??
      `Rediscover • ${new Date().toLocaleDateString("en-GB", {
        timeZone: resolveTimezone(user),
      })}`;
    try {
      // playlist-modify-private/public are already granted scopes, so this
      // works with existing logins; no re-login needed.
      const playlist = await client.createPlaylist(
        name,
        tracks.map((entry) => entry.track.id),
        {
          public: body.public ?? false,
          description: "Forgotten favourites rediscovered with YourSpotify",
        },
      );
      res
        .status(201)
        .send({
          playlist: {
            id: playlist.id,
            name: playlist.name,
            public: playlist.public,
            url: playlist.external_urls?.spotify ?? null,
          },
          trackCount: tracks.length,
          tracks,
        });
    } catch (error) {
      logger.error("[Rediscover] playlist creation failed", error);
      if (error instanceof HttpError && error.status === 403) {
        res
          .status(403)
          .send({
            code: "SPOTIFY_SCOPE_MISSING",
            message:
              "Spotify refused playlist creation (403). Log out and back in to re-grant playlist permissions, then retry.",
          });
        return;
      }
      res
        .status(502)
        .send({
          code: "SPOTIFY_ERROR",
          message: "Spotify playlist creation failed",
        });
    }
  },
);

// ------------------------------------------------- top-songs playlist
//
// POST /spotify/playlists/top  { range, month?, mode, forceNew?,
//                                expectedPlaylistId? }
//   range: "lastMonth" (rolling 30 days) | "last6Months" (rolling 182
//          days) | "allTime" | "month" (calendar month, needs month)
//   month: "YYYY-MM", required iff range === "month", ignored otherwise
//   mode:  "check" | "create" | "update"
//   forceNew: create only; must be true to create when a mapping for
//          the range already exists (the update-vs-new prompt's
//          "Make new"). Without it create refuses 409
//          TOP_PLAYLIST_EXISTS instead of silently duplicating.
//   expectedPlaylistId: the playlistId the client's check saw (null
//          when check saw none). When present (create or update) and
//          the mapping no longer points there, 409
//          TOP_PLAYLIST_CHANGED and nothing is written — the check
//          the user answered is stale, re-check first.
//
// check  -> 200 { exists, playlistId, name, proposedName,
//                 proposedTrackCount, trackCount, skipped, range,
//                 month, rangeKey, start, end } (DB only, no Spotify
//                 call). proposedTrackCount = tracks that would be
//                 added (0 when the range has no plays); trackCount
//                 is the same value, kept for compatibility — it is
//                 NOT the existing playlist's current size.
// create -> new private playlist, mapping repointed at it. 201
//           { playlistId, url, name, added, proposedTrackCount,
//             trackCount (= added), skipped, skippedIds,
//             created: true, recreated: false, ... }
// update -> replace tracks (and name/description) in the mapped
//           playlist: 200, created/recreated false. If there is no
//           mapping, or the playlist was deleted on Spotify / is no
//           longer owned by the user, a new one is created and
//           remapped: 201 with created: true (recreated: true only
//           when a stale mapping existed).
//
// Partial failures after a playlist was created on Spotify include
// { playlistId, url, name, created: true, partial: true, mapped }:
// the mapping is persisted immediately after the create POST, before
// tracks are added, so mapped: true means retrying with mode
// "update" fills that playlist instead of creating an orphan. A
// create that may have reached Spotify but whose response was lost
// (deadline/abort/5xx, no id known) sets ambiguousCreate: true.
//
// Errors are { code, message, ... }: INVALID_MONTH 400, NO_PLAYS 400,
// NO_VALID_TRACKS 400, TOP_PLAYLIST_IN_PROGRESS 409,
// TOP_PLAYLIST_EXISTS 409, TOP_PLAYLIST_CHANGED 409,
// SPOTIFY_SCOPE_MISSING 403 (log out/in), SPOTIFY_AUTH_REQUIRED 403
// (log out/in; incl. a second 401 after token refresh),
// RATE_LIMITED 429 (+ retryAfterMs and a Retry-After header),
// SPOTIFY_BUSY 503, DATABASE_ERROR 500, SPOTIFY_ERROR 502.
// Validation failures use the app-wide 400 shape.
const topPlaylistSchema = z.object({
  range: z.enum(["lastMonth", "last6Months", "allTime", "month"]),
  month: z
    .string()
    .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
    .optional(),
  mode: z.enum(["check", "create", "update"]),
  forceNew: z.boolean().optional(),
  expectedPlaylistId: z.string().max(100).nullable().optional(),
});

/**
 * In-flight create/update per user (not per range: two ranges racing
 * would still interleave Spotify writes and mapping upserts for the
 * same account), so a double-click cannot create two playlists.
 * Single-instance guard; check is never locked and must never
 * release another request's lock (see lockAcquired below).
 */
const topPlaylistInFlight = new Set<string>();

/** A database failure, kept distinct from Spotify failures so the
 * route never reports a DB error as SPOTIFY_ERROR. */
class TopPlaylistDatabaseError extends Error {
  constructor(cause: unknown) {
    super(
      `Top playlist database operation failed: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = "TopPlaylistDatabaseError";
  }
}

const retryAfterText = (retryAfterMs: number) => {
  const seconds = Math.ceil(retryAfterMs / 1000);
  if (seconds < 90) {
    return `about ${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  const minutes = Math.ceil(seconds / 60);
  return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
};

router.post("/playlists/top", logged, withHttpClient, async (req, res) => {
  const { client, user } = req as LoggedRequest & SpotifyRequest;
  const body = validate(req.body ?? {}, topPlaylistSchema);

  if (body.range === "month") {
    const year = body.month ? Number(body.month.slice(0, 4)) : NaN;
    if (!body.month || year < 2000 || year > 2100) {
      res
        .status(400)
        .send({
          code: "INVALID_MONTH",
          message:
            'month must be "YYYY-MM" (year 2000-2100) when range is "month"',
        });
      return;
    }
  }

  const now = new Date();
  const timezone = resolveTimezone(user);
  const resolved = resolveTopPlaylistRange(
    body.range,
    body.month,
    now,
    timezone,
  );
  const rangeFields = {
    range: resolved.range,
    month: resolved.month,
    rangeKey: resolved.rangeKey,
    start: resolved.start?.toISOString() ?? null,
    end: resolved.end.toISOString(),
  };

  const lockKey = user._id.toString();
  let lockAcquired = false;
  if (body.mode !== "check") {
    if (topPlaylistInFlight.has(lockKey)) {
      res
        .status(409)
        .send({
          code: "TOP_PLAYLIST_IN_PROGRESS",
          message: "A top playlist is already being made for this account",
        });
      return;
    }
    topPlaylistInFlight.add(lockKey);
    lockAcquired = true;
  }

  try {
    let rows;
    let mapping;
    try {
      [rows, mapping] = await Promise.all([
        getTopTracksForRange(user, resolved),
        getTopPlaylistMapping(user._id, resolved.rangeKey),
      ]);
    } catch (error) {
      logger.error("[TopPlaylist] database read failed", error);
      res
        .status(500)
        .send({
          code: "DATABASE_ERROR",
          message: "Could not load your top tracks. Try again in a minute.",
          ...rangeFields,
        });
      return;
    }
    const { ids, skippedIds } = selectTopTrackIds(rows);
    const proposedTrackCount = ids.length;

    if (body.mode === "check") {
      res.status(200).send({
        exists: Boolean(mapping),
        playlistId: mapping?.playlistId ?? null,
        name: mapping?.name ?? resolved.name,
        proposedName: resolved.name,
        proposedTrackCount,
        // Compatibility alias: same proposed count, not the existing
        // playlist's current size.
        trackCount: proposedTrackCount,
        skipped: skippedIds.length,
        ...rangeFields,
      });
      return;
    }

    // Check-then-write race guards, before any Spotify call. A stale
    // expectedPlaylistId means the mapping moved since the client's
    // check; a create over an existing mapping needs explicit
    // forceNew (the prompt's "Make new"), never a silent duplicate.
    const currentPlaylistId = mapping?.playlistId ?? null;
    if (
      body.expectedPlaylistId !== undefined &&
      body.expectedPlaylistId !== currentPlaylistId
    ) {
      res
        .status(409)
        .send({
          code: "TOP_PLAYLIST_CHANGED",
          message:
            "The saved top playlist for this range changed since it was checked. Check again before choosing update or new.",
          exists: Boolean(mapping),
          playlistId: currentPlaylistId,
          name: mapping?.name ?? resolved.name,
          proposedName: resolved.name,
          proposedTrackCount,
          trackCount: proposedTrackCount,
          skipped: skippedIds.length,
          ...rangeFields,
        });
      return;
    }
    if (body.mode === "create" && mapping && body.forceNew !== true) {
      res
        .status(409)
        .send({
          code: "TOP_PLAYLIST_EXISTS",
          message:
            "A top playlist for this range already exists. Update it, or confirm making a new one.",
          exists: true,
          playlistId: mapping.playlistId,
          name: mapping.name,
          proposedName: resolved.name,
          proposedTrackCount,
          trackCount: proposedTrackCount,
          skipped: skippedIds.length,
          ...rangeFields,
        });
      return;
    }

    if (rows.length === 0) {
      res
        .status(400)
        .send({
          code: "NO_PLAYS",
          message: `No plays in YourSpotify for ${resolved.label}, so no playlist was ${body.mode === "update" ? "updated" : "created"}`,
          proposedTrackCount,
          trackCount: proposedTrackCount,
          ...rangeFields,
        });
      return;
    }
    if (ids.length === 0) {
      res
        .status(400)
        .send({
          code: "NO_VALID_TRACKS",
          message: `Every top track for ${resolved.label} has an invalid Spotify id (${skippedIds.length} skipped), so no playlist was ${body.mode === "update" ? "updated" : "created"}`,
          proposedTrackCount,
          trackCount: proposedTrackCount,
          skipped: skippedIds.length,
          skippedIds,
          ...rangeFields,
        });
      return;
    }

    const sendRateLimited = (
      retryAfterMs: number,
      extra: Record<string, unknown> = {},
      note = "",
    ) => {
      const retryAfter = Math.max(1, Math.ceil(retryAfterMs / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      res
        .status(429)
        .send({
          code: "RATE_LIMITED",
          message: `Spotify is rate-limiting requests right now. Try again in ${retryAfterText(retryAfterMs)}.${note}`,
          retryAfterMs,
          retryAfter,
          proposedTrackCount,
          trackCount: proposedTrackCount,
          ...extra,
          ...rangeFields,
        });
    };

    // Fail fast while Spotify's 429 gate is active: no call is spent.
    // This pre-check is only an optimisation — gateAware below makes
    // every sub-call re-check at queue execution time, so a gate
    // tripping after this point (queued, between sub-calls, around a
    // 401 refresh) still stops the write spending into the limit.
    const gateRetryAfterMs = client.rateLimitRetryAfterMs();
    if (gateRetryAfterMs > 0) {
      sendRateLimited(gateRetryAfterMs);
      return;
    }

    // Normal priority (behind login's high, ahead of background
    // enrichment), gate-aware, zero in-queue 429 retries, short
    // deadline: a rate limit or a wedged queue fails fast.
    const writeOptions = {
      priority: "normal" as const,
      retry429MaxAttempts: 0,
      deadlineMs: 20_000,
      gateAware: true,
    };
    const description = topPlaylistDescription(
      resolved,
      ids.length,
      now,
      timezone,
    );

    // Partial-failure bookkeeping for the error response.
    let createdPlaylist: SpotifyCreatedPlaylist | null = null;
    let mappingPersisted = false;
    let mappingPersistError: unknown = null;
    let createAttempted = false;
    let updateTargetId: string | null = null;
    let updateWriteStarted = false;

    const persistMapping = async (playlistId: string, name: string) => {
      try {
        await upsertTopPlaylistMapping(
          user._id,
          resolved.rangeKey,
          playlistId,
          name,
        );
      } catch (error) {
        throw new TopPlaylistDatabaseError(error);
      }
    };

    const createAndMap = async (recreated: boolean) => {
      // playlist-modify-private is already a granted scope (see
      // tools/oauth/credentials), so existing logins work; a token
      // predating it gets a 403, mapped below to log-out/in guidance.
      createAttempted = true;
      const playlist = await client.createPlaylist(resolved.name, ids, {
        public: false,
        description,
        ...writeOptions,
        // Persist the mapping the moment the playlist exists, before
        // tracks are added: if the add then fails (429, deadline,
        // ...), the playlist is recorded and a retry updates it
        // instead of orphaning it. A persist failure here is not
        // fatal yet — the add still runs and the persist is retried
        // below; the id is surfaced either way.
        onCreated: async (created) => {
          createdPlaylist = created;
          try {
            await persistMapping(created.id, created.name);
            mappingPersisted = true;
          } catch (error) {
            mappingPersistError = error;
            logger.error(
              `[TopPlaylist] created playlist ${created.id} but persisting its mapping failed; will retry after adding tracks`,
              error,
            );
          }
        },
      });
      if (!mappingPersisted) {
        await persistMapping(playlist.id, playlist.name);
        mappingPersisted = true;
        mappingPersistError = null;
      }
      res
        .status(201)
        .send({
          playlistId: playlist.id,
          url:
            playlist.external_urls?.spotify ??
            `https://open.spotify.com/playlist/${playlist.id}`,
          name: playlist.name,
          added: ids.length,
          proposedTrackCount,
          trackCount: ids.length,
          skipped: skippedIds.length,
          skippedIds,
          created: true,
          recreated,
          ...rangeFields,
        });
    };

    try {
      if (body.mode === "create" || !mapping) {
        await createAndMap(false);
        return;
      }

      // update with a mapping: verify the playlist still exists and is
      // still the user's before replacing anything.
      const existing = await client.getPlaylist(
        mapping.playlistId,
        writeOptions,
      );
      if (!existing || existing.owner?.id !== user.spotifyId) {
        logger.warn(
          `[TopPlaylist] mapped playlist ${mapping.playlistId} for ${resolved.rangeKey} is gone or not owned by ${user.username}; recreating`,
        );
        await createAndMap(true);
        return;
      }
      updateTargetId = existing.id;
      try {
        updateWriteStarted = true;
        await client.updatePlaylistDetails(
          existing.id,
          { name: resolved.name, description, public: false },
          writeOptions,
        );
        await client.replacePlaylistTracks(existing.id, ids, writeOptions);
      } catch (error) {
        // Deleted between the check and the write: recreate + remap.
        if (error instanceof HttpError && error.status === 404) {
          updateWriteStarted = false;
          updateTargetId = null;
          await createAndMap(true);
          return;
        }
        throw error;
      }
      await persistMapping(existing.id, resolved.name);
      mappingPersisted = true;
      res
        .status(200)
        .send({
          playlistId: existing.id,
          url:
            existing.external_urls?.spotify ??
            `https://open.spotify.com/playlist/${existing.id}`,
          name: resolved.name,
          added: ids.length,
          proposedTrackCount,
          trackCount: ids.length,
          skipped: skippedIds.length,
          skippedIds,
          created: false,
          recreated: false,
          ...rangeFields,
        });
    } catch (error) {
      logger.error("[TopPlaylist] playlist write failed", error);

      // Surface whatever Spotify-side state the failure left behind.
      // (Re-widen: TS cannot see the onCreated closure assignment.)
      const created = createdPlaylist as SpotifyCreatedPlaylist | null;
      const partialFields: Record<string, unknown> = created
        ? {
            playlistId: created.id,
            url:
              created.external_urls?.spotify ??
              `https://open.spotify.com/playlist/${created.id}`,
            name: created.name,
            created: true,
            partial: true,
            mapped: mappingPersisted,
          }
        : updateWriteStarted && updateTargetId
          ? {
              playlistId: updateTargetId,
              created: false,
              partial: true,
              mapped: true,
            }
          : {};
      // Best effort: a create POST whose response was lost (deadline
      // abort mid-flight, network failure, Spotify 5xx) may already
      // have created the playlist, but no id is known to record.
      const ambiguousCreate =
        createAttempted &&
        !created &&
        ((error instanceof QueueDeadlineError && error.mayHaveExecuted) ||
          (error instanceof HttpError && error.status >= 500) ||
          (!(error instanceof HttpError) &&
            !(error instanceof RateLimitGateError) &&
            !(error instanceof SpotifyAuthError) &&
            !(error instanceof SpotifyTransientTokenError) &&
            !(error instanceof TopPlaylistDatabaseError) &&
            !(error instanceof QueueDeadlineError)));
      const stateNote = created
        ? mappingPersisted
          ? " The new playlist was saved, so retrying with update will fill it instead of creating another."
          : " A playlist was created on Spotify but could not be recorded here; check Spotify before retrying to avoid a duplicate."
        : ambiguousCreate
          ? " The create request may already have reached Spotify, so a playlist may exist there; check Spotify before retrying to avoid a duplicate."
          : "";
      const stateFields = {
        ...partialFields,
        ...(ambiguousCreate ? { ambiguousCreate: true } : {}),
        ...(mappingPersistError && !mappingPersisted
          ? { mappingError: true }
          : {}),
      };

      if (error instanceof TopPlaylistDatabaseError) {
        res
          .status(500)
          .send({
            code: "DATABASE_ERROR",
            message: `The playlist change reached Spotify but saving it here failed. Try again in a minute.${stateNote}`,
            proposedTrackCount,
            trackCount: proposedTrackCount,
            ...stateFields,
            ...rangeFields,
          });
        return;
      }
      if (
        error instanceof SpotifyAuthError ||
        // A 401 reaching here already survived one forced token
        // refresh + retry in withAuthRetry: the login is dead.
        (error instanceof HttpError && error.status === 401)
      ) {
        res
          .status(403)
          .send({
            code: "SPOTIFY_AUTH_REQUIRED",
            message: `Your Spotify login needs renewing. Log out and back in, then retry.${stateNote}`,
            proposedTrackCount,
            trackCount: proposedTrackCount,
            ...stateFields,
            ...rangeFields,
          });
        return;
      }
      if (error instanceof HttpError && error.status === 403) {
        res
          .status(403)
          .send({
            code: "SPOTIFY_SCOPE_MISSING",
            message: `Spotify refused the playlist change (403). Log out and back in to re-grant playlist permissions, then retry.${stateNote}`,
            proposedTrackCount,
            trackCount: proposedTrackCount,
            ...stateFields,
            ...rangeFields,
          });
        return;
      }
      const rateLimitRetryAfterMs =
        error instanceof HttpError && error.status === 429
          ? (error.retryAfterMs ?? 60_000)
          : error instanceof RateLimitGateError
            ? Math.max(0, error.gateUntil - Date.now())
            : error instanceof SpotifyTransientTokenError &&
                error.status === 429
              ? (error.retryAfterMs ?? 60_000)
              : null;
      if (rateLimitRetryAfterMs !== null) {
        sendRateLimited(rateLimitRetryAfterMs, stateFields, stateNote);
        return;
      }
      if (error instanceof QueueDeadlineError) {
        res
          .status(503)
          .send({
            code: "SPOTIFY_BUSY",
            message: `Spotify requests are backed up right now. Try again in a minute.${stateNote}`,
            proposedTrackCount,
            trackCount: proposedTrackCount,
            ...stateFields,
            ...rangeFields,
          });
        return;
      }
      res
        .status(502)
        .send({
          code: "SPOTIFY_ERROR",
          message: `Spotify playlist creation/update failed.${stateNote}`,
          proposedTrackCount,
          trackCount: proposedTrackCount,
          ...(error instanceof HttpError
            ? { spotifyStatus: error.status }
            : {}),
          ...stateFields,
          ...rangeFields,
        });
    }
  } finally {
    // Only the request that took the lock releases it: a check (or a
    // rejected create/update) must not clear another request's lock.
    if (lockAcquired) {
      topPlaylistInFlight.delete(lockKey);
    }
  }
});
