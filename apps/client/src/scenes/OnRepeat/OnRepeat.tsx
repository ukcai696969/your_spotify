import { PlaylistAdd } from "@mui/icons-material";
import { Alert, Button } from "@mui/material";
import { useCallback, useEffect, useState } from "react";

import Header from "../../components/Header";
import Loader from "../../components/Loader";
import TitleCard from "../../components/TitleCard";
import { TrackList } from "../shared/DisplayList";
import {
  DisplayTrack,
  arr,
  errorMessage,
  featureGet,
  featurePost,
  normalizeTrack,
  num,
  rec,
  str,
} from "../shared/featureApi";
import FeatureNav from "../shared/FeatureNav";

import s from "../shared/shared.module.css";

interface Lists {
  onRepeat: DisplayTrack[];
  forgotten: DisplayTrack[];
  warning?: string;
}

function extractList(raw: unknown, keys: string[]): unknown[] | null {
  if (Array.isArray(raw)) return raw;
  const r = rec(raw);
  for (const key of keys) {
    if (Array.isArray(r[key])) return r[key] as unknown[];
  }
  const generic = arr(raw, ["tracks", "items", "results", "songs"]);
  return generic.length ? generic : null;
}

async function loadLists(): Promise<Lists> {
  // Server: GET /spotify/on-repeat and /spotify/forgotten-favourites,
  // each { tracks: [...] }. Tolerate a combined payload too.
  // payload containing both lists — handle either.
  const [repeatRes, forgottenRes] = await Promise.allSettled([
    featureGet("/spotify/on-repeat"),
    featureGet("/spotify/forgotten-favourites"),
  ]);

  let onRepeat: unknown[] | null = null;
  let forgotten: unknown[] | null = null;
  const errors: string[] = [];

  if (repeatRes.status === "fulfilled") {
    onRepeat = extractList(repeatRes.value, [
      "onRepeat",
      "on_repeat",
      "repeat",
    ]);
    forgotten =
      extractList(repeatRes.value, [
        "forgotten",
        "forgottenFavourites",
        "forgottenFavorites",
      ]) ?? forgotten;
  } else {
    errors.push(errorMessage(repeatRes.reason));
  }
  if (forgottenRes.status === "fulfilled") {
    forgotten =
      extractList(forgottenRes.value, [
        "forgotten",
        "forgottenFavourites",
        "forgottenFavorites",
      ]) ?? forgotten;
    onRepeat =
      extractList(forgottenRes.value, ["onRepeat", "on_repeat", "repeat"]) ??
      onRepeat;
  } else {
    errors.push(errorMessage(forgottenRes.reason));
  }

  if (onRepeat === null && forgotten === null) {
    throw new Error(errors[0] ?? "Could not load these lists.");
  }
  return {
    onRepeat: (onRepeat ?? []).map((t, i) => normalizeTrack(t, i, "count")),
    forgotten: (forgotten ?? []).map((t, i) =>
      normalizeTrack(t, i, "lastPlayed"),
    ),
    warning:
      onRepeat === null || forgotten === null
        ? "One of the lists could not be loaded from the server."
        : undefined,
  };
}

export default function OnRepeat() {
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [playlistResult, setPlaylistResult] = useState<{
    severity: "success" | "error";
    message: string;
    url?: string;
  } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    loadLists()
      .then(setLists)
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(load, [load]);

  const createPlaylist = async () => {
    setCreating(true);
    setPlaylistResult(null);
    try {
      const raw = await featurePost("/spotify/rediscover-playlist", {});
      const r = rec(raw);
      const playlist = rec(r.playlist);
      const id = str(r.playlistId, r.id, playlist.id, playlist.playlistId);
      const url =
        str(r.url, r.externalUrl, r.spotifyUrl, playlist.url) ??
        (id ? `https://open.spotify.com/playlist/${id}` : undefined);
      const count = num(r.trackCount, r.added, r.count, playlist.trackCount);
      const name = str(r.name, playlist.name);
      setPlaylistResult({
        severity: "success",
        message:
          `Rediscover playlist created${name ? `: “${name}”` : ""}` +
          (count !== undefined ? ` with ${count} tracks.` : "."),
        url,
      });
    } catch (err) {
      setPlaylistResult({ severity: "error", message: errorMessage(err) });
    } finally {
      setCreating(false);
    }
  };

  return (
    <div>
      <Header
        title="On repeat & forgotten favourites"
        subtitle="What you can't stop playing, and what you used to love"
        hideInterval
      />
      <div className={s.content}>
        <FeatureNav />
        {loading && <Loader text="Loading your lists…" />}
        {error && !loading && (
          <Alert
            severity="error"
            action={
              <Button color="inherit" size="small" onClick={load}>
                Retry
              </Button>
            }>
            {error}
          </Alert>
        )}
        {!loading && lists && (
          <>
            {lists.warning && <Alert severity="warning">{lists.warning}</Alert>}
            {playlistResult && (
              <Alert severity={playlistResult.severity}>
                {playlistResult.message}{" "}
                {playlistResult.url && (
                  <a href={playlistResult.url} target="_blank" rel="noreferrer">
                    Open in Spotify
                  </a>
                )}
              </Alert>
            )}
            <div className={s.grid2}>
              <TitleCard title="On repeat">
                <TrackList
                  tracks={lists.onRepeat}
                  emptyText="Nothing on repeat right now — your recent heavy rotation will show up here."
                />
              </TitleCard>
              <TitleCard
                title="Forgotten favourites"
                right={
                  <Button
                    size="small"
                    variant="contained"
                    startIcon={<PlaylistAdd />}
                    disabled={creating || lists.forgotten.length === 0}
                    onClick={createPlaylist}>
                    {creating ? "Creating…" : "Create rediscover playlist"}
                  </Button>
                }>
                <TrackList
                  tracks={lists.forgotten}
                  emptyText="No forgotten favourites yet — tracks you loved but haven't played in a while will appear here."
                />
              </TitleCard>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
