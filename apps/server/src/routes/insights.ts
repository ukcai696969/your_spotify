import { Router } from "express";
import { z } from "zod";

import {
  getForgottenFavourites,
  getMonthlyWrapped,
  getOnRepeat,
  getStreaksAndCalendar,
} from "../database/queries/insights";
import { HttpError } from "../tools/apis/queueHttpClient";
import { logger } from "../tools/logger";
import {
  isLoggedOrGuest,
  logged,
  validate,
  withHttpClient,
} from "../tools/middleware";
import { getZonedParts, resolveTimezone } from "../tools/timezone";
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
