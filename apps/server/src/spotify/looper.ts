import { MongoServerSelectionError } from "mongodb";

import {
  getCloseTrackId,
  getUser,
  getUserCount,
  storeInUser,
} from "../database";
import { Infos } from "../database/schemas/info";
import { RecentlyPlayedTrack } from "../database/schemas/track";
import { User } from "../database/schemas/user";
import { spotifyHttpClientFactory } from "../tools/apis/queuedHttpClient.providers";
import { HttpError, QueueDeadlineError } from "../tools/apis/queueHttpClient";
import { SpotifyAPI } from "../tools/apis/spotifyApi";
import { getWithDefault } from "../tools/env";
import { logger } from "../tools/logger";
import { wait } from "../tools/misc";
import { getTracksAlbumsArtists, storeIterationOfLoop } from "./dbTools";
import { mergeSyntheticTracksFromPayload } from "./enrichment";

// In-loop retries are only for transient failures (network / Spotify 5xx).
// The next poll (POLL_INTERVAL_SECONDS, default 60s) is the real retry, so
// retrying 10 times with 30s waits here just stalls every other user for
// ~5 minutes and delays ingestion. 4xx responses (bad cursor, dead token,
// missing scope) will not fix themselves within seconds, so fail fast and
// let the log say why. 429 is handled inside the HTTP queue / rate-limit gate.
const MAX_ATTEMPTS = 3;
const RETRY_WAIT_MS = 10 * 1000;
// Spotify's recently-played endpoint only ever exposes the 50 most recent
// plays; `next` (a `before` cursor) returns nothing beyond that. Cap pages
// anyway so a repeating `next` URL can never spin this loop forever.
const MAX_PAGES = 5;
// Overlap window: re-fetch plays from 2h before the last successful poll
// and let dedup drop the ones already stored. This covers tracks that were
// still playing (or slow to appear in recently-played) at the last poll.
const OVERLAP_MS = 1000 * 60 * 60 * 2;
// Quota cost of polling, honestly: at the default 60s interval the
// poller spends ~60 single Spotify calls/hour/user (plus rare extra
// pages). That is the price of fresh plays and it stays — the
// poller outranks enrichment, which is paced around it. The one
// wasteful case was the empty-result cross-check below: when
// nothing is playing it doubled every poll to ~120 calls/hour all
// night. The cross-check now runs at most once per 15min per user:
// a stuck cursor hiding plays is still caught within 15min (well
// inside Spotify's 50-play window), and normal polls are untouched.
const EMPTY_FALLBACK_MIN_INTERVAL_MS = 15 * 60 * 1000;
const lastEmptyFallbackAt = new Map<string, number>();

export interface RefreshSummary {
  /** Items Spotify returned (after any cursor fallback filtering). */
  returned: number;
  /** New play records stored. */
  stored: number;
  /** Returned items dropped because an identical play was already stored. */
  duplicates: number;
  /** Stored plays flagged blacklistedBy: "artist". */
  blacklisted: number;
  /** Returned items skipped (no track id / no primary artist / in-batch dup). */
  skipped: number;
}

const isRetryable = (error: unknown) => {
  if (error instanceof QueueDeadlineError) {
    // Already waited the full queue deadline; an inline retry would just
    // queue behind whatever wedged/rate-limited us. Next poll is the retry.
    return false;
  }
  if (error instanceof HttpError) {
    // 429 is handled inside the queue / by the rate-limit gate; retrying
    // here too multiplies stalls.
    return error.status === 408 || error.status >= 500;
  }
  return true;
};

const fetchPage = async (api: SpotifyAPI, url: string, username: string) => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const { data } = await api.raw(url);
      if (!data || !Array.isArray(data.items)) {
        throw new Error(
          `Unexpected recently-played response shape: ${JSON.stringify(data)?.slice(0, 200)}`,
        );
      }
      return data as { items: RecentlyPlayedTrack[]; next: string | null };
    } catch (error) {
      lastError = error;
      const status = error instanceof HttpError ? ` HTTP ${error.status}` : "";
      if (!isRetryable(error) || attempt === MAX_ATTEMPTS) {
        logger.error(
          `[${username}]: recently-played fetch failed${status} after ${attempt} attempt(s)`,
          error instanceof Error ? error.message : error,
        );
        throw error;
      }
      logger.warn(
        `[${username}]: recently-played fetch failed${status} (attempt ${attempt}/${MAX_ATTEMPTS}), retrying in ${RETRY_WAIT_MS / 1000}s`,
      );
      await wait(RETRY_WAIT_MS);
    }
  }
  throw lastError;
};

const fetchRecentlyPlayed = async (
  api: SpotifyAPI,
  username: string,
  after: number | null,
): Promise<RecentlyPlayedTrack[]> => {
  const items: RecentlyPlayedTrack[] = [];
  const seenUrls = new Set<string>();
  let nextUrl: string | null =
    after === null
      ? "/me/player/recently-played?limit=50"
      : `/me/player/recently-played?limit=50&after=${after}`;

  for (let page = 0; nextUrl && page < MAX_PAGES; page += 1) {
    if (seenUrls.has(nextUrl)) {
      logger.warn(
        `[${username}]: Spotify pagination repeated a next URL, stopping pagination`,
      );
      break;
    }
    seenUrls.add(nextUrl);
    const data = await fetchPage(api, nextUrl, username);
    items.push(...data.items);
    nextUrl = data.next;
    if (data.items.length === 0) {
      break;
    }
  }
  if (nextUrl) {
    logger.warn(
      `[${username}]: stopped recently-played pagination at ${MAX_PAGES} pages (${items.length} items)`,
    );
  }
  return items;
};

/**
 * One ingestion pass for a user. Exported so a manual-refresh route can call
 * it (see report); `ignoreCursor` fetches the latest 50 plays with no
 * `after` cursor at all, which recovers plays a stuck cursor hid. Dedup
 * makes both modes safe to run at any time.
 */
export const refreshUser = async (
  user: User,
  options: { ignoreCursor?: boolean } = {},
): Promise<RefreshSummary> => {
  const summary: RefreshSummary = {
    returned: 0,
    stored: 0,
    duplicates: 0,
    blacklisted: 0,
    skipped: 0,
  };
  logger.info(`[${user.username}]: refreshing...`);

  if (!user.accessToken) {
    logger.error(
      `User ${user.username} has not access token, please relog to Spotify`,
    );
    return summary;
  }

  const now = Date.now();
  // lastTimestamp is the wall-clock time of the last successful poll, set in
  // storeIterationOfLoop. It must never be in the future (server clock jump)
  // or <= 0 (schema default for users not created via createUser): either
  // makes `after` wrong and Spotify returns 0 items, and because an empty
  // result used to leave lastTimestamp untouched, that state was permanent.
  let base = user.lastTimestamp;
  if (!base || base <= 0) {
    logger.warn(
      `[${user.username}]: lastTimestamp is ${base}, treating as a new user (last 24h)`,
    );
    base = now - 1000 * 60 * 60 * 24;
  } else if (base > now + 1000 * 60 * 5) {
    logger.warn(
      `[${user.username}]: lastTimestamp ${new Date(base).toISOString()} is in the future (server clock skew?), clamping cursor to now`,
    );
    base = now;
  }
  const after = Math.max(0, base - OVERLAP_MS);
  logger.debug(
    `[${user.username}]: recently-played after=${after} (${new Date(after).toISOString()}), lastTimestamp=${user.lastTimestamp}`,
  );

  const spotifyApi = new SpotifyAPI(user._id.toString());
  let items = options.ignoreCursor
    ? await fetchRecentlyPlayed(spotifyApi, user.username, null)
    : await fetchRecentlyPlayed(spotifyApi, user.username, after);

  if (items.length === 0 && !options.ignoreCursor) {
    // A 0-item cursor result is ambiguous: genuinely nothing played in the
    // window, or a cursor Spotify is silently returning nothing for.
    // Cross-check with no cursor (throttled, see
    // EMPTY_FALLBACK_MIN_INTERVAL_MS) and keep only plays inside the
    // window we asked about; dedup drops anything already stored.
    const userKey = user._id.toString();
    const lastFallback = lastEmptyFallbackAt.get(userKey) ?? 0;
    if (Date.now() - lastFallback < EMPTY_FALLBACK_MIN_INTERVAL_MS) {
      logger.debug(
        `[${user.username}]: Spotify returned 0 items; empty-result cross-check throttled (last ran ${Math.round((Date.now() - lastFallback) / 1000)}s ago), advancing cursor`,
      );
      await storeInUser("_id", user._id, { lastTimestamp: Date.now() });
      return summary;
    }
    lastEmptyFallbackAt.set(userKey, Date.now());
    const fallback = await fetchRecentlyPlayed(spotifyApi, user.username, null);
    const inWindow = fallback.filter(
      (item) => new Date(item.played_at).getTime() > after,
    );
    if (inWindow.length > 0) {
      logger.warn(
        `[${user.username}]: cursor query (after=${after}) returned 0 items but no-cursor query returned ${inWindow.length} in-window plays (newest ${inWindow[0]?.played_at}); cursor was hiding plays, processing fallback results`,
      );
      items = inWindow;
    } else {
      logger.info(
        `[${user.username}]: Spotify returned 0 items (cursor and no-cursor check agree), no new music`,
      );
      // Advance the cursor even on an empty poll. The 2h overlap means a
      // play that appears late in recently-played is still caught, and the
      // cursor can no longer get stuck days in the past (or in the future)
      // returning 0 forever.
      await storeInUser("_id", user._id, { lastTimestamp: Date.now() });
      return summary;
    }
  }

  summary.returned = items.length;
  if (items.length >= 50) {
    const oldest = items[items.length - 1]?.played_at;
    logger.warn(
      `[${user.username}]: Spotify returned a full 50 plays (oldest ${oldest}); if more than 50 tracks were played since the last successful poll, the oldest ones are beyond Spotify's recently-played limit and cannot be recovered from this endpoint`,
    );
  }

  const iterationTimestamp = Date.now();
  const spotifyTracks = items.map((e) => e.track).filter(Boolean);
  // File-first imports leave synthetic tracks in the DB; a play of one
  // arriving here carries the full real payload, so merge it in place
  // with no extra Spotify call for that track (simplified artists
  // queue for the enrichment worker). Best-effort: the worker is the
  // backstop, and ingestion must not fail because a merge did.
  await mergeSyntheticTracksFromPayload(spotifyTracks).catch((error) =>
    logger.error(
      `[${user.username}]: synthetic-track payload merge failed; enrichment worker will retry`,
      error,
    ),
  );
  const { tracks, albums, artists } = await getTracksAlbumsArtists(
    user._id.toString(),
    spotifyTracks,
  );

  const blacklistedArtists = user.settings?.blacklistedArtists ?? [];
  const infos: Omit<Infos, "owner">[] = [];
  // Dedup against the DB does not see plays queued earlier in this same
  // batch, so overlapping pages (or the fallback) could insert a play twice.
  const seenInBatch = new Set<string>();
  for (const item of items) {
    if (!item.track?.id) {
      // Local files / removed tracks can come back with a null id; there is
      // nothing stable to store or dedup against.
      summary.skipped += 1;
      logger.warn(
        `[${user.username}]: skipping play with no track id (local file?) played_at=${item.played_at} name=${item.track?.name ?? "unknown"}`,
      );
      continue;
    }
    const batchKey = `${item.track.id}|${item.played_at}`;
    if (seenInBatch.has(batchKey)) {
      summary.skipped += 1;
      continue;
    }
    seenInBatch.add(batchKey);

    const date = new Date(item.played_at);
    const duplicate = await getCloseTrackId(
      user._id.toString(),
      item.track.id,
      date,
      30,
    );
    if (duplicate.length > 0) {
      summary.duplicates += 1;
      continue;
    }
    const [primaryArtist] = item.track.artists ?? [];
    if (!primaryArtist) {
      summary.skipped += 1;
      logger.warn(
        `[${user.username}]: skipping play with no primary artist track=${item.track.id} (${item.track.name}) played_at=${item.played_at}`,
      );
      continue;
    }
    const isBlacklisted = blacklistedArtists.includes(primaryArtist.id);
    if (isBlacklisted) {
      summary.blacklisted += 1;
    }
    infos.push({
      played_at: date,
      durationMs: item.track.duration_ms,
      albumId: item.track.album.id,
      primaryArtistId: primaryArtist.id,
      artistIds: item.track.artists.map((e) => e.id),
      id: item.track.id,
      ...(isBlacklisted ? { blacklistedBy: "artist" } : {}),
    });
  }

  // storeIterationOfLoop only advances lastTimestamp after the infos are
  // stored, so a failure here is retried next poll instead of losing plays.
  await storeIterationOfLoop(
    user._id.toString(),
    iterationTimestamp,
    tracks,
    albums,
    artists,
    infos,
  );
  summary.stored = infos.length;
  logger.info(
    `[${user.username}]: Spotify returned ${summary.returned}, stored ${summary.stored} new plays (${summary.blacklisted} blacklisted), skipped ${summary.duplicates} duplicates + ${summary.skipped} unusable; ${tracks.length} new tracks, ${albums.length} new albums, ${artists.length} new artists`,
  );
  return summary;
};

const WAIT_MS = getWithDefault("POLL_INTERVAL_SECONDS", 60) * 1000;

export const dbLoop = async () => {
  // Gate value we last logged, so a long gate logs once per episode
  // instead of once per pass while we wait it out.
  let loggedGateUntil = 0;
  while (true) {
    // Rate-limit gate: a 429 (see queueHttpClient) pauses polling until
    // Spotify's Retry-After (capped there at 30min) instead of every user
    // in the pass hammering into the same limit. Manual refresh calls
    // refreshUser directly and bypasses this gate on purpose.
    const gateUntil = spotifyHttpClientFactory.rateLimitedUntil();
    const gateRemainingMs = gateUntil - Date.now();
    if (gateRemainingMs > 0) {
      if (loggedGateUntil !== gateUntil) {
        loggedGateUntil = gateUntil;
        logger.warn(
          `[DbLoop] Spotify rate-limit gate active until ${new Date(gateUntil).toISOString()} (${gateRemainingMs}ms remaining), pausing polling`,
        );
      }
      await wait(Math.min(gateRemainingMs, WAIT_MS));
      continue;
    }
    try {
      const nbUsers = await getUserCount();
      logger.info(`[DbLoop] starting for ${nbUsers} users`);
      let gateTripped = false;
      for (let i = 0; i < nbUsers && !gateTripped; i += 1) {
        const users = await getUser(i);
        for (const us of users) {
          // A 429 during this pass trips the gate; stop the pass rather
          // than sending the remaining users into the same limit.
          const trippedUntil = spotifyHttpClientFactory.rateLimitedUntil();
          if (trippedUntil > Date.now()) {
            logger.warn(
              `[DbLoop] Spotify rate-limit gate tripped until ${new Date(trippedUntil).toISOString()}, breaking pass`,
            );
            gateTripped = true;
            break;
          }
          try {
            await refreshUser(us);
          } catch (error) {
            if (
              (error instanceof HttpError && error.status === 429) ||
              error instanceof QueueDeadlineError
            ) {
              const until = spotifyHttpClientFactory.rateLimitedUntil();
              logger.warn(
                `[${us.username}]: ${error instanceof QueueDeadlineError ? "queue deadline exceeded" : "Spotify 429 rate limited"}, breaking pass; rate-limit gate until ${
                  until > Date.now()
                    ? new Date(until).toISOString()
                    : "not active"
                }`,
                error.message,
              );
              gateTripped = true;
              break;
            }
            logger.error(`[${us.username}]: Error during refresh`, error);
            if (error instanceof HttpError) {
              logger.info("Response of failed request", error.message);
              continue;
            }
            logger.info(
              "There appears to be issues with either your internet connection or Spotify",
            );
          }
        }
      }
    } catch (error) {
      logger.error(error);
      if (error instanceof MongoServerSelectionError) {
        logger.error("Exiting because mongo is unreachable");
        process.exit(1);
      }
    }
    await wait(WAIT_MS);
  }
};
