import { Router } from "express";

import { TrackSummary } from "../database/queries/insights";
import {
  getFirstAdminOrUser,
  getSongs,
  getUserFromField,
} from "../database/queries/user";
import { User } from "../database/schemas/user";
import { SpotifyAPI } from "../tools/apis/spotifyApi";
import { get } from "../tools/env";
import { logger } from "../tools/logger";

/**
 * Public now-playing (fork feature), mounted at /public.
 *
 * Privacy: OFF by default. It only answers when either
 *  - NOW_PLAYING_PUBLIC=true (serves the first admin / first user), or
 *  - ?token=<publicToken> matches a user's existing public token
 *    (the same token the guest stats view uses), serving that user.
 * Otherwise it returns 403 and reveals nothing.
 *
 * Live state needs the user-read-currently-playing Spotify scope; tokens
 * issued before that scope existed get a 403 from Spotify, in which case
 * this falls back to the last played track from the database until the
 * user logs out and back in once.
 */
export const router = Router();

interface NowPlayingPayload {
  isPlaying: boolean;
  source: "spotify" | "history";
  track: TrackSummary | null;
  progressMs: number | null;
  /** Convenience mirrors of track.durationMs / track.externalUrl. */
  durationMs: number | null;
  spotifyUrl: string | null;
  playedAt: string | null;
  user: { username: string };
}

const withConvenience = (
  payload: Omit<NowPlayingPayload, "durationMs" | "spotifyUrl">,
): NowPlayingPayload => ({
  ...payload,
  durationMs: payload.track?.durationMs ?? null,
  spotifyUrl: payload.track?.externalUrl ?? null,
});

// Public endpoints get polled; cache per user so Spotify is hit at most
// once every 15 seconds no matter how many viewers there are.
const CACHE_MS = 15_000;
const cache = new Map<
  string,
  { expiresAt: number; payload: NowPlayingPayload }
>();

function liveTrackSummary(item: any): TrackSummary {
  return {
    id: item.id,
    name: item.name,
    uri: item.uri ?? null,
    durationMs: item.duration_ms ?? null,
    artists: (item.artists ?? []).map((artist: any) => ({
      id: artist.id,
      name: artist.name,
    })),
    album: item.album
      ? {
          id: item.album.id,
          name: item.album.name,
          images: item.album.images ?? [],
        }
      : null,
    externalUrl: item.external_urls?.spotify ?? null,
  };
}

async function lastPlayed(user: User): Promise<NowPlayingPayload> {
  const [row] = await getSongs(user._id.toString(), 0, 1);
  if (!row?.track) {
    return withConvenience({
      isPlaying: false,
      source: "history",
      track: null,
      progressMs: null,
      playedAt: null,
      user: { username: user.username },
    });
  }
  const track = row.track;
  return withConvenience({
    isPlaying: false,
    source: "history",
    track: {
      id: track.id,
      name: track.name,
      uri: track.uri ?? null,
      durationMs: track.duration_ms ?? null,
      artists: (track.full_artists ?? []).map((artist: any) => ({
        id: artist.id,
        name: artist.name,
      })),
      album: track.full_album
        ? {
            id: track.full_album.id,
            name: track.full_album.name,
            images: track.full_album.images ?? [],
          }
        : null,
      externalUrl: track.external_urls?.spotify ?? null,
    },
    progressMs: null,
    playedAt: row.played_at ? new Date(row.played_at).toISOString() : null,
    user: { username: user.username },
  });
}

async function buildNowPlaying(user: User): Promise<NowPlayingPayload> {
  try {
    const client = new SpotifyAPI(user._id.toString());
    const current = await client.currentlyPlaying();
    if (current?.item && current.item.type === "track") {
      return withConvenience({
        isPlaying: current.is_playing,
        source: "spotify",
        track: liveTrackSummary(current.item),
        progressMs: current.progress_ms,
        playedAt: null,
        user: { username: user.username },
      });
    }
    // Nothing playing (204), or a podcast/ad: show last played instead.
    return lastPlayed(user);
  } catch (error) {
    // Most likely a pre-scope token (403) or Spotify being unreachable.
    // History fallback keeps the endpoint useful either way.
    logger.warn(
      "[NowPlaying] live Spotify lookup failed, falling back to history",
      error instanceof Error ? error.message : error,
    );
    return lastPlayed(user);
  }
}

router.get("/now-playing", async (req, res) => {
  const token =
    typeof req.query.token === "string" ? req.query.token : undefined;

  let user: User | null = null;
  let viaToken = false;
  if (token) {
    user = (await getUserFromField(
      "publicToken",
      token,
      false,
    )) as unknown as User | null;
    if (!user) {
      res.status(403).send({ code: "INVALID_PUBLIC_TOKEN" });
      return;
    }
    viaToken = true;
  } else if (get("NOW_PLAYING_PUBLIC") === true) {
    user = await getFirstAdminOrUser();
    if (!user) {
      res.status(404).send({ code: "NO_USER" });
      return;
    }
  } else {
    res
      .status(403)
      .send({
        code: "NOW_PLAYING_DISABLED",
        message:
          "Set NOW_PLAYING_PUBLIC=true or pass a valid public token to enable now-playing",
      });
    return;
  }

  const cacheKey = user._id.toString();
  const cached = cache.get(cacheKey);
  let payload: NowPlayingPayload;
  if (cached && cached.expiresAt > Date.now()) {
    payload = cached.payload;
  } else {
    payload = await buildNowPlaying(user);
    cache.set(cacheKey, { expiresAt: Date.now() + CACHE_MS, payload });
  }

  res.set(
    "Cache-Control",
    viaToken ? "private, max-age=15" : "public, max-age=15",
  );
  res.status(200).send(payload);
});
