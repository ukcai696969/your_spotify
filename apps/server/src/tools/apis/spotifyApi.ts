import { Types } from "mongoose";

import { getUserFromField, storeInUser } from "../../database";
import { SpotifyAlbum } from "../../database/schemas/album";
import { SpotifyArtist } from "../../database/schemas/artist";
import { SpotifyTrack } from "../../database/schemas/track";
import { logger } from "../logger";
import { chunk, wait } from "../misc";
import { spotifyProvider } from "../oauth/Provider";
import { HttpError, QueueDeadlineError } from "./queueHttpClient";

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

  private async checkToken(forceRefresh = false) {
    const user = await getUserFromField(
      "_id",
      new Types.ObjectId(this.userId),
      true,
    );
    let access: string | null | undefined = user?.accessToken;
    if (!user) {
      throw new Error("User not found");
    }
    if (!user.spotifyId) {
      throw new Error("User has no spotify id");
    }
    // Refresh the token if it expires in less than two minutes (1000ms * 120),
    // or when forced after a 401 (revoked/rotated token whose stored expiry
    // still looks valid — previously that 401 repeated every poll forever).
    if (forceRefresh || Date.now() > user.expiresIn - 1000 * 120) {
      const token = user.refreshToken;
      if (!token) {
        logger.error(
          `Spotify token refresh impossible for ${user.username}: no refresh token stored, user must log in again`,
        );
        throw new Error("User has no refresh token");
      }
      let infos;
      try {
        infos = await spotifyProvider.refresh(token);
      } catch (error) {
        const detail =
          error instanceof HttpError
            ? `HTTP ${error.status}: ${error.body.slice(0, 200)}`
            : error instanceof Error
              ? error.message
              : String(error);
        logger.error(
          `Spotify token refresh FAILED for ${user.username} (${detail}). If this is invalid_grant, the refresh token is dead and the user must log in again; polling will keep failing until then.`,
        );
        throw error;
      }

      await storeInUser("_id", user._id, infos);
      logger.info(
        `Refreshed token for ${user.username}${infos.refreshToken ? " (refresh token rotated)" : ""}`,
      );
      access = infos.accessToken;
    }
    if (access) {
      return spotifyProvider.getHttpClient(access);
    } else {
      throw new Error("Could not get any access token");
    }
  }

  /**
   * Run a request with a valid token; on a 401 force one refresh and retry
   * exactly once. A second 401 is a real auth/scope problem and propagates.
   */
  private async withAuthRetry<T>(
    fn: (client: Awaited<ReturnType<SpotifyAPI["checkToken"]>>) => Promise<T>,
  ): Promise<T> {
    const client = await this.checkToken();
    try {
      return await fn(client);
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        logger.warn(
          "Spotify returned 401 with a token that looked valid; forcing one refresh and retrying",
        );
        const refreshedClient = await this.checkToken(true);
        return fn(refreshedClient);
      }
      throw error;
    }
  }

  public async raw(url: string) {
    return this.withAuthRetry((client) => client.get(url));
  }

  public async playTrack(trackUri: string) {
    return this.withAuthRetry((client) =>
      client.put("/me/player/play", { data: { uris: [trackUri] } }),
    );
  }

  public async me() {
    const res = await this.withAuthRetry((client) =>
      client.get("/me", { priority: "high" }),
    );
    return res.data as SpotifyMe;
  }

  public async playlists() {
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

  private async handleAddIdsToPlaylist(id: string, ids: string[]) {
    const chunks = chunk(ids, 100);
    for (let i = 0; i < chunks.length; i += 1) {
      const chk = chunks[i]!;

      const client = await this.checkToken();
      await client.post(`/playlists/${id}/tracks`, {
        data: { uris: chk.map((trackId) => `spotify:track:${trackId}`) },
      });
    }
  }

  public async addToPlaylist(id: string, ids: string[]) {
    await this.checkToken();
    return this.handleAddIdsToPlaylist(id, ids);
  }

  public async createPlaylist(
    name: string,
    ids: string[],
    options?: { public?: boolean; description?: string },
  ): Promise<SpotifyCreatedPlaylist> {
    const client = await this.checkToken();
    const { data } = await client.post(`/me/playlists`, {
      data: {
        name,
        // Defaults preserve the historical behaviour of this method.
        public: options?.public ?? true,
        collaborative: false,
        description: options?.description ?? "",
      },
    });
    await this.handleAddIdsToPlaylist(data.id, ids);
    return data as SpotifyCreatedPlaylist;
  }

  /**
   * Live playback state. Requires the user-read-currently-playing scope;
   * tokens issued before that scope was added get a 403 from Spotify,
   * which callers should treat as "fall back to history" until re-login.
   * Returns null when Spotify reports nothing playing (204).
   */
  public async currentlyPlaying(): Promise<SpotifyCurrentlyPlaying | null> {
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

  async getTrack(id: string) {
    try {
      const client = await this.checkToken();
      const res = await client.get(`/tracks/${id}`);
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

  async getArtist(id: string) {
    try {
      const client = await this.checkToken();
      const res = await client.get(`/artists/${id}`);
      return res.data as SpotifyArtist;
    } catch (e) {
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
