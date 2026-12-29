import Axios from "axios";

import { api } from "../../services/apis/api";
import { getApiEndpoint } from "../../services/tools";

/**
 * Client for the fork's extra feature endpoints (/spotify/streaks,
 * /spotify/on-repeat, /spotify/forgotten-favourites,
 * /spotify/monthly-wrapped, /spotify/rediscover-playlist,
 * /public/now-playing).
 *
 * The shared `api` service (services/apis/api.ts) does not export its
 * get/post helpers and is owned by another workstream, so this mirrors its
 * pattern: same API_ENDPOINT base ("/api" behind Caddy in production),
 * credentials included, public guest token forwarded when present.
 * Unlike the shared instance there is deliberately NO 401 -> /login
 * interceptor: the public now-playing page must degrade gracefully instead
 * of bouncing anonymous visitors to the login screen.
 */
const axios = Axios.create({
  baseURL: getApiEndpoint(),
  withCredentials: true,
});

export async function featureGet<T = unknown>(
  path: string,
  params: Record<string, unknown> = {},
): Promise<T> {
  const { data } = await axios.get<T>(path, {
    params: { ...params, token: api.publicToken ?? undefined },
  });
  return data;
}

export interface FeaturePostOptions {
  /** Abort the request after this many milliseconds (axios timeout). */
  timeoutMs?: number;
}

export async function featurePost<T = unknown>(
  path: string,
  body: Record<string, unknown> = {},
  options: FeaturePostOptions = {},
): Promise<T> {
  const { data } = await axios.post<T>(path, body, {
    params: { token: api.publicToken ?? undefined },
    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
  });
  return data;
}

/** Public GET via fetch (no auth redirect side effects). Throws on !ok. */
export async function publicGet<T = unknown>(path: string): Promise<T> {
  const base = (getApiEndpoint() ?? "").replace(/\/$/, "");
  const res = await fetch(`${base}${path}`, { credentials: "include" });
  if (!res.ok) {
    const err = new Error(`Request failed (${res.status})`) as Error & {
      status?: number;
    };
    err.status = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

export function errorMessage(err: unknown): string {
  const anyErr = err as {
    response?: { status?: number; data?: unknown };
    status?: number;
    message?: string;
  };
  const data = anyErr?.response?.data;
  if (data && typeof data === "object") {
    const dataRec = data as Record<string, unknown>;
    for (const key of ["message", "error", "detail"]) {
      if (typeof dataRec[key] === "string" && dataRec[key])
        return dataRec[key] as string;
    }
  }
  if (typeof data === "string" && data.trim()) return data;
  const status = anyErr?.response?.status ?? anyErr?.status;
  if (status === 404) return "This feature is not available on the server yet.";
  if (status === 401 || status === 403)
    return "You need to be signed in to see this.";
  if (status) return `Request failed (${status}). Please try again.`;
  return anyErr?.message ?? "Something went wrong. Please try again.";
}

/* ------------------------------------------------------------------ */
/* Defensive normalisation: the server shapes are being built in      */
/* parallel, so accept the plausible variants instead of assuming one */
/* exact payload.                                                      */
/* ------------------------------------------------------------------ */

export type Rec = Record<string, unknown>;

export function rec(value: unknown): Rec {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Rec)
    : {};
}

/** First array found: the value itself, or under one of `keys`. */
export function arr(value: unknown, keys: string[] = []): unknown[] {
  if (Array.isArray(value)) return value;
  const r = rec(value);
  for (const key of keys) {
    if (Array.isArray(r[key])) return r[key] as unknown[];
  }
  return [];
}

export function str(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

export function num(...values: unknown[]): number | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() && Number.isFinite(Number(v)))
      return Number(v);
  }
  return undefined;
}

function imageFrom(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const url = imageFrom(item);
      if (url) return url;
    }
    return undefined;
  }
  const r = rec(value);
  return str(r.url, r.src);
}

function artistNames(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const names = value
      .map((v) => (typeof v === "string" ? v : str(rec(v).name)))
      .filter(Boolean);
    return names.length ? names.join(", ") : undefined;
  }
  return str(rec(value).name);
}

export interface DisplayTrack {
  key: string;
  id?: string;
  name: string;
  artist: string;
  album?: string;
  image?: string;
  count?: number;
  /** e.g. "last played 3 months ago" / "12 plays this week" */
  detail?: string;
}

export function normalizeTrack(
  item: unknown,
  index = 0,
  detailMode: "count" | "lastPlayed" | "none" = "count",
): DisplayTrack {
  const r = rec(item);
  const track = rec(r.track ?? r.song ?? r.item ?? r);
  const album = rec(r.album ?? track.album ?? track.full_album);
  const artist =
    artistNames(r.artist) ??
    artistNames(r.artists) ??
    artistNames(track.artists) ??
    artistNames(track.full_artists) ??
    str(r.artistName, track.artistName) ??
    "Unknown artist";
  const lastPlayed = str(
    r.lastPlayedAt,
    r.last_played_at,
    r.lastPlayed,
    r.played_at,
    track.lastPlayedAt,
  );
  const count = num(
    r.count,
    r.plays,
    r.playCount,
    r.play_count,
    r.total,
    track.count,
  );
  const name = str(track.name, track.title, r.name, r.title) ?? "Unknown track";
  const id = str(track.id, track._id, r.id, r._id, r.trackId);
  return {
    key: `${id ?? name}-${index}`,
    id,
    name,
    artist,
    album: str(album.name, r.albumName, track.albumName),
    image:
      imageFrom(r.image) ??
      imageFrom(r.artwork) ??
      imageFrom(r.artworkUrl) ??
      imageFrom(r.albumArt) ??
      imageFrom(album.images) ??
      imageFrom(track.images) ??
      imageFrom(rec(r.artist).images),
    count,
    detail:
      detailMode === "lastPlayed" && lastPlayed
        ? `Last played ${formatDate(lastPlayed)}`
        : detailMode !== "none" && count !== undefined
          ? `${count} ${count === 1 ? "play" : "plays"}`
          : detailMode === "lastPlayed"
            ? undefined
            : lastPlayed
              ? `Last played ${formatDate(lastPlayed)}`
              : undefined,
  };
}

export interface DisplayArtist {
  key: string;
  id?: string;
  name: string;
  image?: string;
  count?: number;
  genres: string[];
}

export function normalizeArtist(item: unknown, index = 0): DisplayArtist {
  const r = rec(item);
  const artist = rec(r.artist ?? r.item ?? r);
  const name = str(artist.name, r.name) ?? "Unknown artist";
  const id = str(artist.id, artist._id, r.id, r._id);
  const genres = arr(artist.genres ?? r.genres).filter(
    (g): g is string => typeof g === "string",
  );
  return {
    key: `${id ?? name}-${index}`,
    id,
    name,
    image:
      imageFrom(artist.images) ?? imageFrom(r.image) ?? imageFrom(r.images),
    count: num(r.count, r.plays, r.playCount, artist.count),
    genres,
  };
}

export function formatDate(value: string | Date): string {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

/** 0-23 -> "2pm" style label. */
export function formatHour(hour: number): string {
  const h = ((Math.round(hour) % 24) + 24) % 24;
  if (h === 0) return "12am";
  if (h === 12) return "12pm";
  return h < 12 ? `${h}am` : `${h - 12}pm`;
}

/** Milliseconds -> "3h 12m" / "45m" / "30s". */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0m";
  const totalMinutes = Math.round(ms / 60000);
  if (totalMinutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}
