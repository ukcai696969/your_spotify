import {
  getTopArtistsInRange,
  getTopTracksInRange,
  getTotalsInRange,
  getTrackCountsInRange,
  getTrackSummariesByIds,
  TrackPlayStats,
} from "../database/queries/insights";
import { getFirstAdminOrUser } from "../database/queries/user";
import { User } from "../database/schemas/user";
import { get, getWithDefault } from "./env";
import { logger } from "./logger";
import {
  dateStringInTimezone,
  getZonedParts,
  resolveTimezone,
} from "./timezone";

/**
 * Discord weekly recap (fork feature, single-user instance design).
 *
 * - Disabled unless DISCORD_WEBHOOK_URL is set. The URL is a secret: it is
 *   only ever read from the environment and never logged.
 * - The scheduled recap covers the first admin user (oldest account with
 *   admin=true), falling back to the first user overall. That matches a
 *   personal instance; other users do not get recaps.
 * - Schedule: DISCORD_RECAP_DAY (0=Sunday..6=Saturday, default 1=Monday),
 *   DISCORD_RECAP_HOUR (default 9) and DISCORD_RECAP_MINUTE (default 0),
 *   in the recap user's timezone (app settings, else TIMEZONE env, else
 *   Europe/Paris). The window is the 7 days ending when it fires, compared
 *   with the 7 days before that for the biggest riser.
 * - A plain 60s interval checks the clock; no cron dependency. If the
 *   server is down at the scheduled minute that week's recap is skipped
 *   (use POST /discord-recap/test to send one manually).
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export interface WeeklyRecap {
  username: string;
  start: string;
  end: string;
  totalPlays: number;
  totalMinutes: number;
  topTrack: TrackPlayStats | null;
  topArtist: { name: string; count: number; minutes: number } | null;
  biggestRiser: {
    track: TrackPlayStats["track"];
    thisWeek: number;
    previousWeek: number;
    increase: number;
  } | null;
}

export async function buildWeeklyRecap(
  user: User,
  end: Date = new Date(),
): Promise<WeeklyRecap> {
  const start = new Date(end.getTime() - 7 * DAY_MS);
  const previousStart = new Date(end.getTime() - 14 * DAY_MS);

  const [topTracks, topArtists, totals, thisWeek, previousWeek] =
    await Promise.all([
      getTopTracksInRange(user, start, end, 1),
      getTopArtistsInRange(user, start, end, 1),
      getTotalsInRange(user, start, end),
      getTrackCountsInRange(user, start, end),
      getTrackCountsInRange(user, previousStart, start),
    ]);

  let riserId: string | null = null;
  let riserIncrease = 0;
  let riserThisWeek = 0;
  for (const [trackId, count] of thisWeek) {
    const increase = count - (previousWeek.get(trackId) ?? 0);
    if (
      increase > riserIncrease ||
      (increase === riserIncrease && increase > 0 && count > riserThisWeek)
    ) {
      riserId = trackId;
      riserIncrease = increase;
      riserThisWeek = count;
    }
  }
  let biggestRiser: WeeklyRecap["biggestRiser"] = null;
  if (riserId && riserIncrease > 0) {
    const summaries = await getTrackSummariesByIds([riserId]);
    const track = summaries.get(riserId);
    if (track) {
      biggestRiser = {
        track,
        thisWeek: riserThisWeek,
        previousWeek: previousWeek.get(riserId) ?? 0,
        increase: riserIncrease,
      };
    }
  }

  const topArtist = topArtists[0];
  return {
    username: user.username,
    start: start.toISOString(),
    end: end.toISOString(),
    totalPlays: totals.count,
    totalMinutes: totals.minutes,
    topTrack: topTracks[0] ?? null,
    topArtist: topArtist
      ? {
          name: topArtist.artist.name,
          count: topArtist.count,
          minutes: topArtist.minutes,
        }
      : null,
    biggestRiser,
  };
}

const truncate = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1)}…` : value;

const formatMinutes = (minutes: number) => {
  if (minutes < 60) {
    return `${Math.round(minutes)} min`;
  }
  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
};

const trackLabel = (stats: TrackPlayStats) => {
  const artists = stats.track.artists.map((artist) => artist.name).join(", ");
  return artists ? `${stats.track.name} — ${artists}` : stats.track.name;
};

export function recapToDiscordPayload(recap: WeeklyRecap) {
  const range = `${recap.start.slice(0, 10)} to ${recap.end.slice(0, 10)}`;
  const thumbnail = recap.topTrack?.track.album?.images?.[0]?.url;
  return {
    username: "YourSpotify",
    embeds: [
      {
        title: truncate(`🎧 Weekly recap — ${recap.username}`, 256),
        description: `Your last 7 days of listening (${range})`,
        color: 0x1db954,
        ...(thumbnail ? { thumbnail: { url: thumbnail } } : {}),
        fields: [
          {
            name: "Top track",
            value: truncate(
              recap.topTrack
                ? `${trackLabel(recap.topTrack)} (${recap.topTrack.count} plays)`
                : "No plays this week",
              1024,
            ),
            inline: false,
          },
          {
            name: "Top artist",
            value: truncate(
              recap.topArtist
                ? `${recap.topArtist.name} (${recap.topArtist.count} plays)`
                : "—",
              1024,
            ),
            inline: true,
          },
          {
            name: "Listening time",
            value: `${formatMinutes(recap.totalMinutes)} · ${recap.totalPlays} plays`,
            inline: true,
          },
          {
            name: "Biggest riser",
            value: truncate(
              recap.biggestRiser
                ? `${recap.biggestRiser.track.name} — ${recap.biggestRiser.previousWeek} → ${recap.biggestRiser.thisWeek} plays (+${recap.biggestRiser.increase})`
                : "—",
              1024,
            ),
            inline: false,
          },
        ],
        footer: { text: "YourSpotify weekly recap" },
        timestamp: recap.end,
      },
    ],
  };
}

export class DiscordWebhookNotConfiguredError extends Error {
  constructor() {
    super("DISCORD_WEBHOOK_URL is not set");
  }
}

/** Build and post the recap for one user. Throws on webhook failure. */
export async function sendDiscordRecap(user: User): Promise<WeeklyRecap> {
  const webhookUrl = get("DISCORD_WEBHOOK_URL");
  if (!webhookUrl) {
    throw new DiscordWebhookNotConfiguredError();
  }
  const recap = await buildWeeklyRecap(user);
  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(recapToDiscordPayload(recap)),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    // Status only: the webhook URL itself must never end up in logs.
    throw new Error(`Discord webhook responded ${response.status}`);
  }
  logger.info(`[DiscordRecap] sent weekly recap for ${user.username}`);
  return recap;
}

/** The user the scheduled recap is for: first admin, else first user. */
export const getRecapUser = getFirstAdminOrUser;

let schedulerStarted = false;

/**
 * Start the weekly scheduler. No-op (with an info log) when no webhook is
 * configured. Safe to call once at server start, after the DB connects.
 */
export function startDiscordRecapScheduler(): void {
  if (schedulerStarted) {
    return;
  }
  if (!get("DISCORD_WEBHOOK_URL")) {
    logger.info(
      "[DiscordRecap] DISCORD_WEBHOOK_URL not set, weekly recap disabled",
    );
    return;
  }
  schedulerStarted = true;
  const day = getWithDefault("DISCORD_RECAP_DAY", 1);
  const hour = getWithDefault("DISCORD_RECAP_HOUR", 9);
  const minute = getWithDefault("DISCORD_RECAP_MINUTE", 0);
  logger.info(
    `[DiscordRecap] scheduled weekly recap on day ${day} at ${hour}:${minute
      .toString()
      .padStart(2, "0")} (recap user's timezone)`,
  );

  let lastSentDate: string | null = null;
  let sending = false;
  const tick = async () => {
    if (sending) {
      return;
    }
    try {
      const user = await getRecapUser();
      if (!user) {
        return;
      }
      const timezone = resolveTimezone(user);
      const now = new Date();
      const parts = getZonedParts(now, timezone);
      const today = dateStringInTimezone(now, timezone);
      if (
        parts.weekday !== day ||
        parts.hour !== hour ||
        parts.minute !== minute ||
        lastSentDate === today
      ) {
        return;
      }
      sending = true;
      lastSentDate = today;
      await sendDiscordRecap(user);
    } catch (error) {
      logger.error("[DiscordRecap] failed to send weekly recap", error);
    } finally {
      sending = false;
    }
  };
  const timer = setInterval(() => {
    tick().catch((error) => logger.error("[DiscordRecap]", error));
  }, 60_000);
  // Never keep the process alive just for the recap check.
  timer.unref?.();
}
