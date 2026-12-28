import { LinearProgress } from "@mui/material";
import { useEffect, useRef, useState } from "react";

import Text from "../../components/Text";
import {
  DisplayTrack,
  formatDate,
  formatDurationMs,
  normalizeTrack,
  num,
  publicGet,
  rec,
  str,
} from "../shared/featureApi";

import s from "../shared/shared.module.css";

type State =
  | { kind: "loading" }
  | { kind: "not-enabled" }
  | { kind: "nothing" }
  | {
      kind: "track";
      track: DisplayTrack;
      isPlaying: boolean;
      progressMs?: number;
      durationMs?: number;
      fetchedAt: number;
      spotifyUrl?: string;
      lastPlayedAt?: string;
    };

function parseNowPlaying(raw: unknown): State {
  if (!raw || typeof raw !== "object") return { kind: "nothing" };
  const r = rec(raw);
  if (r.enabled === false || r.status === "disabled") {
    return { kind: "not-enabled" };
  }
  const trackRaw = r.track ?? r.item ?? r.current ?? r.nowPlaying ?? r;
  const trackRec = rec(trackRaw);
  const hasTrack = Boolean(
    str(trackRec.name, trackRec.title) && (trackRaw !== r || r.name || r.title),
  );
  if (!hasTrack) return { kind: "nothing" };

  const isPlaying =
    r.isPlaying === true ||
    r.playing === true ||
    r.currentlyPlaying === true ||
    r.is_playing === true ||
    r.status === "playing";
  return {
    kind: "track",
    track: normalizeTrack(trackRaw),
    isPlaying,
    progressMs: num(r.progressMs, r.progress_ms, r.progress),
    durationMs: num(
      r.durationMs,
      r.duration_ms,
      trackRec.durationMs,
      trackRec.duration_ms,
    ),
    fetchedAt: Date.now(),
    spotifyUrl: str(
      r.spotifyUrl,
      r.url,
      rec(trackRec.external_urls).spotify,
      rec(r.external_urls).spotify,
    ),
    lastPlayedAt: str(r.lastPlayedAt, r.playedAt, r.played_at, r.timestamp),
  };
}

/**
 * Public now-playing page (route is outside PrivateRoute and Layout).
 * Polls GET /public/now-playing every 15s (passing ?token= through);
 * 403 means the feature is not
 * enabled on the server, which is shown as a friendly state, not an error.
 */
export default function NowPlaying() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [, setTick] = useState(0);
  const failures = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const poll = async () => {
      try {
        const token = new URLSearchParams(window.location.search).get("token");
        const raw = await publicGet(
          `/public/now-playing${token ? `?token=${encodeURIComponent(token)}` : ""}`,
        );
        if (cancelled) return;
        failures.current = 0;
        setState(parseNowPlaying(raw));
      } catch (err) {
        if (cancelled) return;
        const status = (err as { status?: number }).status;
        if (status === 403 || status === 404 || status === 501) {
          setState({ kind: "not-enabled" });
        } else {
          failures.current += 1;
          // Keep showing the last known track through transient failures.
          setState((prev) =>
            prev.kind === "track" && failures.current < 3
              ? prev
              : { kind: "nothing" },
          );
        }
      }
    };
    poll();
    const interval = setInterval(poll, 15000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  // Tick once a second so the progress bar moves between polls.
  useEffect(() => {
    if (state.kind !== "track" || !state.isPlaying) return undefined;
    const interval = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(interval);
  }, [state]);

  return (
    <div className={s.nowPlaying}>
      {state.kind === "loading" && (
        <Text size="normal" greyed>
          Loading…
        </Text>
      )}
      {state.kind === "not-enabled" && (
        <>
          <Text element="h1" size="huge">
            Now playing
          </Text>
          <Text size="normal" greyed>
            This page isn&apos;t enabled yet.
          </Text>
        </>
      )}
      {state.kind === "nothing" && (
        <>
          <Text element="h1" size="huge">
            Nothing playing
          </Text>
          <Text size="normal" greyed>
            Check back in a bit — this page refreshes automatically.
          </Text>
        </>
      )}
      {state.kind === "track" && (
        <>
          <Text size="normal" greyed>
            {state.isPlaying ? (
              <>
                <span className={s.liveDot} />
                Now playing
              </>
            ) : state.lastPlayedAt ? (
              `Last played ${formatDate(state.lastPlayedAt)}`
            ) : (
              "Last played"
            )}
          </Text>
          {state.track.image && (
            <img
              className={s.nowArtwork}
              src={state.track.image}
              alt={`${state.track.album ?? state.track.name} artwork`}
            />
          )}
          <div>
            <Text element="h1" size="huge">
              {state.spotifyUrl ? (
                <a
                  href={state.spotifyUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: "inherit", textDecoration: "none" }}>
                  {state.track.name}
                </a>
              ) : (
                state.track.name
              )}
            </Text>
            <Text element="div" size="big" greyed>
              {state.track.artist}
              {state.track.album ? ` · ${state.track.album}` : ""}
            </Text>
          </div>
          {state.durationMs !== undefined && state.durationMs > 0 && (
            <div style={{ width: "min(320px, 80vw)" }}>
              <LinearProgress
                variant="determinate"
                value={Math.min(
                  100,
                  (((state.progressMs ?? 0) +
                    (state.isPlaying ? Date.now() - state.fetchedAt : 0)) /
                    state.durationMs) *
                    100,
                )}
              />
              <Text size="small" greyed>
                {formatDurationMs(
                  Math.min(
                    state.durationMs,
                    (state.progressMs ?? 0) +
                      (state.isPlaying ? Date.now() - state.fetchedAt : 0),
                  ),
                )}{" "}
                / {formatDurationMs(state.durationMs)}
              </Text>
            </div>
          )}
        </>
      )}
    </div>
  );
}
