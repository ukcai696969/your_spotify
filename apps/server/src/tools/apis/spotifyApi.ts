import { Types } from "mongoose";

import { getUserFromField, storeInUser } from "../../database";
import { SpotifyAlbum } from "../../database/schemas/album";
import { SpotifyArtist } from "../../database/schemas/artist";
import { SpotifyTrack } from "../../database/schemas/track";
import { noteUserSpotifyAction } from "../../spotify/enrichmentPacing";
import { logger } from "../logger";
import { chunk, wait } from "../misc";
import { spotifyProvider, SpotifyTokenEndpointError } from "../oauth/Provider";
import { spotifyTrackUris } from "../topPlaylist";
import { spotifyHttpClientFactory } from "./queuedHttpClient.providers";
import {
  HttpError,
  QueueDeadlineError,
  RateLimitGateError,
  RequestPriority,
} from "./queueHttpClient";

/**
 * The stored credentials for this user cannot produce a usable access
 * token (no refresh token, no Spotify id, refresh rejected e.g.
 * invalid_grant). Distinct from transient/rate-limit failures so
 * background work can skip this user (with a cooldown) and try another
 * candidate instead of wedging on the first broken account forever.
 */
export class SpotifyAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpotifyAuthError";
  }
}

/**
 * Token refresh failed transiently (429 / 5xx / network / malformed
 * response from the token endpoint). The stored refresh token may be
 * perfectly good: background work must back off globally and must NOT
 * put this user in per-user auth cooldown or try to burn through the
 * candidate list against a struggling token endpoint.
 */
export class SpotifyTransientTokenError extends Error {
  public readonly status?: number;
  public readonly code?: string;
  public readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: { status?: number; code?: string; retryAfterMs?: number } = {},
  ) {
    super(message);
    this.name = "SpotifyTransientTokenError";
    this.status = options.status;
    this.code = options.code;
    this.retryAfterMs = options.retryAfterMs;
  }
}

const SPOTIFY_ID = /^[0-9A-Za-z]{22}$/;

/**
 * Batch endpoints take a comma-joined id list in the query string.
 * Validate every id's format and encode each one before joining, so a
 * malformed id can never smuggle extra query parameters or poison the
 * whole batch request shape. Callers park/filter invalid ids first;
 * reaching here with one is a programming error.
 */
/**
 * Refuse to spend a Spotify call while the shared rate-limit gate is
 * active. Enrichment checks the gate before every (sub-)call; this is
 * the same check at the batch-method level so chunk loops and any
 * future caller are covered too.
 */
const throwIfRateLimitGateActive = () => {
  const gateUntil = spotifyHttpClientFactory.rateLimitedUntil();
  if (gateUntil > Date.now()) {
    throw new RateLimitGateError(gateUntil);
  }
};

/**
 * Gate-check for low-priority work and for explicitly gate-aware
 * callers (top-playlist writes at normal priority): never gate the
 * poller or login paths, which pass neither.
 */
const throwIfGateActiveForPriority = (
  priority?: RequestPriority,
  gateAware?: boolean,
) => {
  if (priority === "low" || gateAware) {
    throwIfRateLimitGateActive();
  }
};

const batchIdsParam = (ids: string[]) => {
  for (const id of ids) {
    if (!SPOTIFY_ID.test(id)) {
      throw new Error(`Invalid Spotify id passed to batch lookup: ${id}`);
    }
  }
  return ids.map((id) => encodeURIComponent(id)).join(",");
};

export interface SpotifyMe {
  id: string;
  display_name: string;
}

interface SpotifyPlaylist {
  id: string;
  name: string;
  owner: { id: string };
}

export interface SpotifyCreatedPlaylist {
  id: string;
  name: string;
  public: boolean | null;
  external_urls?: { spotify?: string };
}

export interface SpotifyPlaylistDetails {
  id: string;
  name: string;
  public: boolean | null;
  external_urls?: { spotify?: string };
  owner?: { id: string };
  // Feb 2026: playlist `tracks` field renamed to `items`.
  items?: { total: number };
}

/**
 * Queue behaviour for a playlist write. User-facing writes that must
 * fail fast (top-playlist) pass retry429MaxAttempts: 0 and a short
 * deadline so a Spotify rate limit surfaces immediately instead of
 * queueing retries behind the poller/login traffic.
 */
export interface PlaylistWriteOptions {
  priority?: RequestPriority;
  retry429MaxAttempts?: number;
  deadlineMs?: number;
  /**
   * Fail fast (RateLimitGateError, no Spotify call spent) if the
   * shared 429 gate is active at any point: before each sub-call,
   * before/after a 401 token-refresh retry, and again at queue
   * execution time. Lets a normal-priority user-facing write respect
   * the gate without dropping to low priority behind enrichment.
   * Defaults off, preserving rediscover / Tops behaviour.
   */
  gateAware?: boolean;
  /**
   * createPlaylist only: invoked with the created playlist
   * immediately after the create POST succeeds and BEFORE any tracks
   * are added, so the caller can persist the playlist id first. If
   * adding tracks then fails, the playlist is already recorded and a
   * retry can update it instead of orphaning it and creating another.
   * Errors thrown by the callback abort the track add and propagate.
   */
  onCreated?: (playlist: SpotifyCreatedPlaylist) => Promise<void> | void;
}

/** Queue config fields shared by every playlist sub-call. */
const playlistQueueOptions = (options?: PlaylistWriteOptions) => ({
  priority: options?.priority,
  retry429MaxAttempts: options?.retry429MaxAttempts,
  deadlineMs: options?.deadlineMs,
  respectRateLimitGate: options?.gateAware,
});

export interface SpotifyCurrentlyPlaying {
  is_playing: boolean;
  progress_ms: number | null;
  timestamp?: number;
  currently_playing_type?: string;
  item: SpotifyTrack | null;
}

/**
 * Album/artist metadata lookups are best-effort: a 404 (or other failure)
 * yields `undefined` and the caller carries on without that metadata.
 * Rate limiting must NOT be swallowed, though: a 429 / queue deadline
 * hidden as `undefined` defeats the rate-limit gate and lets an import
 * report success while silently dropping artist/album metadata for every
 * remaining item. A 403 is likewise a real auth/scope problem (e.g. token
 * predates a scope) that must surface, not masquerade as "not found".
 */
function rethrowIfRateLimitedOrForbidden(e: unknown): void {
  if (e instanceof QueueDeadlineError) {
    throw e;
  }
  if (e instanceof HttpError && (e.status === 429 || e.status === 403)) {
    throw e;
  }
}

/**
 * Retry policy for history-import Spotify lookups (misc.retryPromise has
 * no predicate support). Transient failures (5xx, 408, network) retry up
 * to `max` attempts, `timeSeconds` apart, as before. A 429, a queue
 * deadline, or any other 4xx fails fast instead: retrying a rate limit
 * inline for 10 x 30s just hammers Spotify while it is telling us to
 * back off, and a non-408 4xx will not succeed on retry. Throwing marks
 * the import state "failure" with metadata kept, so it can be resumed
 * later from the stored position.
 */
export async function retryImportLookup<T>(
  fn: () => Promise<T>,
  max = 10,
  timeSeconds = 30,
): Promise<T> {
  let lastError: unknown;
  for (let i = 0; i < max; i += 1) {
    const isLastTry = i === max - 1;
    try {
      return await fn();
    } catch (e) {
      const nonRetryable =
        e instanceof QueueDeadlineError ||
        (e instanceof HttpError &&
          e.status >= 400 &&
          e.status < 500 &&
          e.status !== 408);
      if (nonRetryable) {
        logger.error(
          `Spotify import lookup failed with a non-retryable error (${
            e instanceof HttpError ? `HTTP ${e.status}` : "queue deadline"
          }); failing the import now so it can be retried later instead of retrying inline`,
        );
        throw e;
      }
      lastError = e;
      logger.error(
        `Retrying crashed promise, ${i + 1}/${max}${
          isLastTry ? "" : `, retrying in ${timeSeconds} seconds...`
        }`,
      );
    }
    if (!isLastTry) {
      await wait(timeSeconds * 1000);
    }
  }
  throw lastError;
}

export class SpotifyAPI {
  constructor(private readonly userId: string) {}

  /**
   * In-flight token refresh per user, shared across every SpotifyAPI
   * instance (poller, enrichment worker, routes). Spotify may rotate
   * the refresh token on refresh: two concurrent refreshes with the
   * same stored token can leave the loser holding a dead token and
   * overwrite the winner's stored credentials. Single-flight makes
   * concurrent callers share one refresh and its result.
   */
  private static refreshInFlight = new Map<string, Promise<string>>();

  private async checkToken(forceRefresh = false) {
    const user = await getUserFromField(
      "_id",
      new Types.ObjectId(this.userId),
      true,
    );
    if (!user) {
      throw new SpotifyAuthError("User not found");
    }
    if (!user.spotifyId) {
      throw new SpotifyAuthError("User has no spotify id");
    }
    // Refresh the token if it expires in less than two minutes (1000ms * 120),
    // or when forced after a 401 (revoked/rotated token whose stored expiry
    // still looks valid — previously that 401 repeated every poll forever).
    const needsRefresh =
      forceRefresh || Date.now() > user.expiresIn - 1000 * 120;
    if (!needsRefresh && user.accessToken) {
      return spotifyProvider.getHttpClient(user.accessToken);
    }
    const access = await this.refreshSingleFlight(
      user.accessToken,
      forceRefresh,
    );
    if (access) {
      return spotifyProvider.getHttpClient(access);
    }
    throw new SpotifyAuthError("Could not get any access token");
  }

  private refreshSingleFlight(
    seenAccessToken: string | null | undefined,
    forceRefresh: boolean,
  ): Promise<string> {
    const existing = SpotifyAPI.refreshInFlight.get(this.userId);
    if (existing) {
      return existing;
    }
    const flight = (async (): Promise<string> => {
      // Re-read the stored credentials after acquiring the flight:
      // another caller may have refreshed (and rotated the refresh
      // token) between our first read and now, in which case the
      // stored access token is already fresh and refreshing again
      // with a stale view is exactly the rotation race to avoid.
      const user = await getUserFromField(
        "_id",
        new Types.ObjectId(this.userId),
        true,
      );
      if (!user) {
        throw new SpotifyAuthError("User not found");
      }
      if (!user.spotifyId) {
        throw new SpotifyAuthError("User has no spotify id");
      }
      const storedIsFresh =
        Boolean(user.accessToken) && Date.now() <= user.expiresIn - 1000 * 120;
      if (storedIsFresh && !forceRefresh) {
        return user.accessToken!;
      }
      if (
        storedIsFresh &&
        forceRefresh &&
        user.accessToken !== seenAccessToken
      ) {
        // Someone refreshed since the caller read the token that got
        // the 401; the stored one is a different, fresh token.
        return user.accessToken!;
      }
      const token = user.refreshToken;
      if (!token) {
        logger.error(
          `Spotify token refresh impossible for ${user.username}: no refresh token stored, user must log in again`,
        );
        throw new SpotifyAuthError("User has no refresh token");
      }
      let infos;
      try {
        infos = await spotifyProvider.refresh(token);
      } catch (error) {
        // Classify from the typed status/code, never the message:
        // only invalid_grant / 400 / 401 mean the refresh token is
        // dead. 429 / 5xx / network / malformed responses are
        // transient — misclassifying them as dead credentials put
        // healthy users into auth cooldown and burned through every
        // candidate against a struggling token endpoint.
        if (error instanceof SpotifyTokenEndpointError) {
          const dead =
            error.code === "invalid_grant" ||
            error.status === 400 ||
            error.status === 401;
          if (dead) {
            logger.error(
              `Spotify token refresh FAILED for ${user.username} (HTTP ${error.status}${error.code ? ` ${error.code}` : ""}): the refresh token is dead and the user must log in again; polling will keep failing until then.`,
            );
            throw new SpotifyAuthError(
              `Spotify token refresh failed for ${user.username}: HTTP ${error.status} ${error.code ?? ""}`.trim(),
            );
          }
          logger.warn(
            `Spotify token refresh transiently failed for ${user.username} (HTTP ${error.status}${error.code ? ` ${error.code}` : ""}${error.retryAfterMs ? `, Retry-After ${error.retryAfterMs}ms` : ""}); credentials not treated as dead, backing off`,
          );
          throw new SpotifyTransientTokenError(
            `Spotify token refresh transiently failed for ${user.username}: HTTP ${error.status} ${error.code ?? ""}`.trim(),
            {
              status: error.status,
              code: error.code,
              retryAfterMs: error.retryAfterMs,
            },
          );
        }
        // Untyped failure (programming/DB-adjacent): treat as
        // transient rather than condemning the credential.
        logger.warn(
          `Spotify token refresh failed for ${user.username} with an untyped error; treating as transient`,
          error,
        );
        throw new SpotifyTransientTokenError(
          `Spotify token refresh transiently failed for ${user.username}: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
      await storeInUser("_id", user._id, infos);
      logger.info(
        `Refreshed token for ${user.username}${infos.refreshToken ? " (refresh token rotated)" : ""}`,
      );
      return infos.accessToken;
    })();
    SpotifyAPI.refreshInFlight.set(this.userId, flight);
    return flight.finally(() => {
      if (SpotifyAPI.refreshInFlight.get(this.userId) === flight) {
        SpotifyAPI.refreshInFlight.delete(this.userId);
      }
    });
  }

  /**
   * Run a request with a valid token; on a 401 force one refresh and retry
   * exactly once. A second 401 is a real auth/scope problem and propagates.
   */
  private async withAuthRetry<T>(
    fn: (client: Awaited<ReturnType<SpotifyAPI["checkToken"]>>) => Promise<T>,
    priority?: RequestPriority,
    gateAware?: boolean,
  ): Promise<T> {
    // Low-priority / gate-aware: check the gate before spending even
    // a token refresh, and again around the 401 auth-retry — the gate
    // may have tripped (another request's 429) while this request
    // was queued/in flight, and the retry must not spend into it.
    // The queue re-checks at execution too. Poller/login pass neither
    // and are never gated here.
    throwIfGateActiveForPriority(priority, gateAware);
    const client = await this.checkToken();
    try {
      return await fn(client);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        throwIfGateActiveForPriority(priority, gateAware);
        logger.warn(
          "Spotify returned 401 with a token that looked valid; forcing one refresh and retrying",
        );
        const refreshedClient = await this.checkToken(true);
        throwIfGateActiveForPriority(priority, gateAware);
        return fn(refreshedClient);
      }
      throw error;
    }
  }

  public async raw(url: string) {
    return this.withAuthRetry((client) => client.get(url));
  }

  public async playTrack(trackUri: string) {
    noteUserSpotifyAction();
    return this.withAuthRetry((client) =>
      client.put("/me/player/play", { data: { uris: [trackUri] } }),
    );
  }

  public async me() {
    // Login-adjacent user action: enrichment yields around it. The
    // OAuth callback itself bypasses the queue entirely (routes/oauth).
    noteUserSpotifyAction();
    const res = await this.withAuthRetry((client) =>
      client.get("/me", { priority: "high" }),
    );
    return res.data as SpotifyMe;
  }

  public async playlists() {
    noteUserSpotifyAction();
    const items: SpotifyPlaylist[] = [];

    let nextUrl = "/me/playlists?limit=50";
    while (nextUrl) {
      const thisUrl = nextUrl;

      const client = await this.checkToken();
      const res = await client.get(thisUrl);
      nextUrl = res.data.next;
      items.push(...res.data.items);
    }
    return items;
  }

  /**
   * Milliseconds until the shared Spotify 429 rate-limit gate lifts
   * (0 = no gate). User-facing writes check this first and fail fast
   * with a clear message instead of spending a call into the limit.
   */
  public rateLimitRetryAfterMs(): number {
    return Math.max(
      0,
      spotifyHttpClientFactory.rateLimitedUntil() - Date.now(),
    );
  }

  private async handleAddIdsToPlaylist(
    id: string,
    ids: string[],
    options?: PlaylistWriteOptions,
  ) {
    noteUserSpotifyAction();
    for (const chk of chunk(ids, 100)) {
      // Feb 2026: POST /playlists/{id}/tracks removed, use /items.
      // Each chunk re-checks the gate (withAuthRetry + queue
      // execution), so a gate tripping between chunks stops the rest.
      await this.withAuthRetry(
        (client) =>
          client.post(`/playlists/${encodeURIComponent(id)}/items`, {
            data: { uris: spotifyTrackUris(chk) },
            ...playlistQueueOptions(options),
          }),
        options?.priority,
        options?.gateAware,
      );
    }
  }

  public async addToPlaylist(
    id: string,
    ids: string[],
    options?: PlaylistWriteOptions,
  ) {
    return this.handleAddIdsToPlaylist(id, ids, options);
  }

  public async createPlaylist(
    name: string,
    ids: string[],
    options?: { public?: boolean; description?: string } & PlaylistWriteOptions,
  ): Promise<SpotifyCreatedPlaylist> {
    noteUserSpotifyAction();
    const { data } = await this.withAuthRetry(
      (client) =>
        client.post(`/me/playlists`, {
          data: {
            name,
            // Defaults preserve the historical behaviour of this method.
            public: options?.public ?? true,
            collaborative: false,
            description: options?.description ?? "",
          },
          ...playlistQueueOptions(options),
        }),
      options?.priority,
      options?.gateAware,
    );
    const playlist = data as SpotifyCreatedPlaylist;
    // Persist-before-add hook (see PlaylistWriteOptions.onCreated):
    // from here on the playlist exists on Spotify whatever happens.
    await options?.onCreated?.(playlist);
    await this.handleAddIdsToPlaylist(playlist.id, ids, options);
    return playlist;
  }

  /**
   * Fetch a playlist's details, or null when Spotify says it does not
   * exist (404: deleted, or private and not ours) or the stored id is
   * malformed. Other errors (403/429/5xx) propagate.
   */
  public async getPlaylist(
    id: string,
    options?: PlaylistWriteOptions,
  ): Promise<SpotifyPlaylistDetails | null> {
    noteUserSpotifyAction();
    if (!SPOTIFY_ID.test(id)) {
      return null;
    }
    try {
      const res = await this.withAuthRetry(
        (client) =>
          client.get(
            `/playlists/${encodeURIComponent(id)}?fields=id,name,public,external_urls,owner(id),items(total)`,
            playlistQueueOptions(options),
          ),
        options?.priority,
        options?.gateAware,
      );
      return res.data as SpotifyPlaylistDetails;
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  public async updatePlaylistDetails(
    id: string,
    details: { name: string; description: string; public?: boolean },
    options?: PlaylistWriteOptions,
  ) {
    noteUserSpotifyAction();
    await this.withAuthRetry(
      (client) =>
        client.put(`/playlists/${encodeURIComponent(id)}`, {
          data: {
            name: details.name,
            description: details.description,
            ...(details.public !== undefined ? { public: details.public } : {}),
          },
          ...playlistQueueOptions(options),
        }),
      options?.priority,
      options?.gateAware,
    );
  }

  /**
   * Replace a playlist's tracks with exactly `ids` (PUT replaces;
   * further 100-track chunks append). An empty list clears the playlist.
   */
  public async replacePlaylistTracks(
    id: string,
    ids: string[],
    options?: PlaylistWriteOptions,
  ) {
    noteUserSpotifyAction();
    const chunks = chunk(ids, 100);
    const [first, ...rest] = chunks;
    // Feb 2026: PUT /playlists/{id}/tracks removed, use /items.
    await this.withAuthRetry(
      (client) =>
        client.put(`/playlists/${encodeURIComponent(id)}/items`, {
          data: { uris: spotifyTrackUris(first ?? []) },
          ...playlistQueueOptions(options),
        }),
      options?.priority,
      options?.gateAware,
    );
    for (const chk of rest) {
      await this.handleAddIdsToPlaylist(id, chk, options);
    }
  }

  /**
   * Live playback state. Requires the user-read-currently-playing scope;
   * tokens issued before that scope was added get a 403 from Spotify,
   * which callers should treat as "fall back to history" until re-login.
   * Returns null when Spotify reports nothing playing (204).
   */
  public async currentlyPlaying(): Promise<SpotifyCurrentlyPlaying | null> {
    // Deliberately no enrichment user-quiet stamp: the now-playing
    // page polls this every ~15s, so stamping would pause
    // enrichment indefinitely while it is open. The "high" queue
    // tier below already puts this ahead of enrichment.
    const res = await this.withAuthRetry((client) =>
      client.get<SpotifyCurrentlyPlaying | undefined>(
        "/me/player/currently-playing",
        { priority: "high" },
      ),
    );
    if (res.status === 204 || !res.data) {
      return null;
    }
    return res.data;
  }

  async getTrack(id: string, options: { priority?: RequestPriority } = {}) {
    try {
      // Enrichment's single-id fallback passes priority "low": it then
      // goes through withAuthRetry so the rate-limit gate is checked
      // before the call and around the 401 retry, queues behind the
      // poller/clicks, and never retries a 429 inline. Default
      // callers keep the historical direct path unchanged.
      const res =
        options.priority === "low"
          ? await this.withAuthRetry(
              (client) =>
                client.get(`/tracks/${encodeURIComponent(id)}`, {
                  priority: "low",
                  deadlineMs: 5 * 60 * 1000,
                  retry429MaxAttempts: 0,
                }),
              "low",
            )
          : await (await this.checkToken()).get(`/tracks/${id}`);
      return res.data as SpotifyTrack;
    } catch (e) {
      // Only a real 404 means the track does not exist; a 400 means the id
      // itself is invalid (poison id from an import file / stored info).
      // Both are permanent for this id, so return undefined (callers cache
      // it as non-existent) instead of throwing on every import resume /
      // poll forever. Transient errors (429, 403, 5xx, network, auth,
      // queue deadline) must propagate: callers such as the history
      // importer cache `undefined` as "track does not exist" and would
      // silently drop every play of it while reporting success.
      if (e instanceof HttpError && (e.status === 404 || e.status === 400)) {
        if (e.status === 400) {
          logger.warn(
            `Track ${id} rejected by Spotify as an invalid id (400), treating as not found`,
          );
        }
        return undefined;
      }
      throw e;
    }
  }

  async getTracks(spotifyIds: string[]) {
    const tracks: (SpotifyTrack | undefined)[] = [];
    for (const id of spotifyIds) {
      const track = await this.getTrack(id);
      tracks.push(track);
    }
    return tracks;
  }

  /**
   * Real batch lookup: GET /tracks?ids= (max 100 ids per call), used by
   * the deferred-enrichment worker. Endpoint reality: reviewers
   * flagged the batch endpoints as removed in Spotify's Feb 2026
   * changes, but live on 29 Dec 2026 this app got a 429
   * QUOTA_EXCEEDED (not 404) from GET /tracks?ids=, so the endpoint
   * responds for this app. It also appears to cost ~1 quota unit per
   * id, so the worker only ever sends tiny batches (default 5; see
   * enrichmentPacing). If the endpoint is ever removed for this app,
   * the worker's systemic-failure guard falls back to single-id
   * GET /tracks/{id} instead of parking healthy tracks. Unlike getTracks above (one call
   * per id, kept for existing callers' error semantics), this returns
   * an array aligned with the input where a track Spotify no longer
   * knows is `null`, and HTTP errors propagate untouched: 429 / queue
   * deadline / 403 mean "back off", a 400 means a poison id in the
   * batch. Callers must pass strictly validated ids.
   */
  async getTracksBatch(
    spotifyIds: string[],
    options: { priority?: RequestPriority } = {},
  ): Promise<(SpotifyTrack | null)[]> {
    // Background enrichment is the only caller: low priority so it
    // always yields to the poller, a long queue deadline so yielding
    // does not kill it, and no in-queue 429 retries (the rate-limit
    // gate + worker backoff own that, without competing retries).
    const priority = options.priority ?? "low";
    const tracks: (SpotifyTrack | null)[] = [];
    for (const ids of chunk(spotifyIds, 100)) {
      if (ids.length === 0) {
        continue;
      }
      throwIfGateActiveForPriority(priority);
      const res = await this.withAuthRetry(
        (client) =>
          client.get(`/tracks?ids=${batchIdsParam(ids)}`, {
            priority,
            deadlineMs: priority === "low" ? 5 * 60 * 1000 : undefined,
            retry429MaxAttempts: priority === "low" ? 0 : undefined,
          }),
        priority,
      );
      const batch = (res.data as { tracks?: unknown })?.tracks;
      if (!Array.isArray(batch)) {
        throw new Error(
          `Unexpected /tracks batch response shape: ${JSON.stringify(res.data)?.slice(0, 200)}`,
        );
      }
      // Spotify aligns the response with the requested ids; pad/truncate
      // defensively so index i always means ids[i].
      for (let i = 0; i < ids.length; i += 1) {
        tracks.push((batch[i] as SpotifyTrack | null) ?? null);
      }
    }
    return tracks;
  }

  /**
   * Real batch lookup: GET /artists?ids= (max 50 ids per call).
   * Same alignment/null/error contract as getTracksBatch, including
   * the per-id quota cost and the single-id fallback if the batch
   * endpoint ever stops responding for this app.
   */
  async getArtistsBatch(
    spotifyIds: string[],
    options: { priority?: RequestPriority } = {},
  ): Promise<(SpotifyArtist | null)[]> {
    const priority = options.priority ?? "low";
    const artists: (SpotifyArtist | null)[] = [];
    for (const ids of chunk(spotifyIds, 50)) {
      if (ids.length === 0) {
        continue;
      }
      throwIfGateActiveForPriority(priority);
      const res = await this.withAuthRetry(
        (client) =>
          client.get(`/artists?ids=${batchIdsParam(ids)}`, {
            priority,
            deadlineMs: priority === "low" ? 5 * 60 * 1000 : undefined,
            retry429MaxAttempts: priority === "low" ? 0 : undefined,
          }),
        priority,
      );
      const batch = (res.data as { artists?: unknown })?.artists;
      if (!Array.isArray(batch)) {
        throw new Error(
          `Unexpected /artists batch response shape: ${JSON.stringify(res.data)?.slice(0, 200)}`,
        );
      }
      for (let i = 0; i < ids.length; i += 1) {
        artists.push((batch[i] as SpotifyArtist | null) ?? null);
      }
    }
    return artists;
  }

  async getAlbum(id: string) {
    try {
      const client = await this.checkToken();
      const res = await client.get(`/albums/${id}`);
      return res.data as SpotifyAlbum;
    } catch (e) {
      rethrowIfRateLimitedOrForbidden(e);
      return undefined;
    }
  }

  async getAlbums(spotifyIds: string[]) {
    const albums: (SpotifyAlbum | undefined)[] = [];
    for (const id of spotifyIds) {
      const album = await this.getAlbum(id);
      albums.push(album);
    }
    return albums;
  }

  async getArtist(id: string, options: { priority?: RequestPriority } = {}) {
    try {
      const res =
        options.priority === "low"
          ? await this.withAuthRetry(
              (client) =>
                client.get(`/artists/${encodeURIComponent(id)}`, {
                  priority: "low",
                  deadlineMs: 5 * 60 * 1000,
                  retry429MaxAttempts: 0,
                }),
              "low",
            )
          : await (await this.checkToken()).get(`/artists/${id}`);
      return res.data as SpotifyArtist;
    } catch (e) {
      if (options.priority === "low") {
        // Enrichment fallback: only a real 400/404 means "not found"
        // (park it). Anything else (429, gate, 403, 5xx, deadline)
        // must propagate so the worker backs off instead of parking
        // a healthy artist for a week on a transient failure.
        if (e instanceof HttpError && (e.status === 404 || e.status === 400)) {
          return undefined;
        }
        throw e;
      }
      rethrowIfRateLimitedOrForbidden(e);
      return undefined;
    }
  }

  async getArtists(spotifyIds: string[]) {
    const artists: (SpotifyArtist | undefined)[] = [];
    for (const id of spotifyIds) {
      const artist = await this.getArtist(id);
      artists.push(artist);
    }
    return artists;
  }

  public async search(track: string, artist: string) {
    try {
      const client = await this.checkToken();
      const limitedTrack = track.slice(0, 100);
      const limitedArtist = artist.slice(0, 100);
      const res = await client.get(
        `/search?q=track:${encodeURIComponent(
          limitedTrack,
        )}+artist:${encodeURIComponent(limitedArtist)}&type=track&limit=10`,
      );
      return res.data.tracks.items[0] as SpotifyTrack;
    } catch (e) {
      if (e instanceof HttpError) {
        if (e.status === 404) {
          return undefined;
        }
      }
      throw e;
    }
  }
}
