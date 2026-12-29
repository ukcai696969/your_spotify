import { Download } from "@mui/icons-material";
import { Alert, Button } from "@mui/material";
import { useEffect, useMemo, useState } from "react";

import Header from "../../components/Header";
import Loader from "../../components/Loader";
import Text from "../../components/Text";
import TitleCard from "../../components/TitleCard";
import { api } from "../../services/apis/api";
import { ArtistList, TrackList } from "../shared/DisplayList";
import {
  DisplayArtist,
  DisplayTrack,
  arr,
  errorMessage,
  featureGet,
  normalizeArtist,
  normalizeTrack,
  num,
  rec,
  str,
} from "../shared/featureApi";
import FeatureNav from "../shared/FeatureNav";
import TopPlaylistButton from "../shared/TopPlaylistButton";

import s from "../shared/shared.module.css";

interface WrappedData {
  tracks: DisplayTrack[];
  artists: DisplayArtist[];
  minutes: number;
  plays: number;
  topGenre?: string;
}

function monthKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

function monthLabel(key: string): string {
  const [y, m] = key.split("-").map(Number);
  return new Date(y!, m! - 1, 1).toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

function shiftMonth(key: string, delta: number): string {
  const [y, m] = key.split("-").map(Number);
  return monthKey(new Date(y!, m! - 1 + delta, 1));
}

function truncate(ctx: CanvasRenderingContext2D, text: string, max: number) {
  if (ctx.measureText(text).width <= max) return text;
  let out = text;
  while (out.length > 1 && ctx.measureText(`${out}…`).width > max) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

/** Renders the shareable Wrapped card (1080×1350 PNG) entirely in-browser. */
function downloadShareImage(month: string, data: WrappedData) {
  const W = 1080;
  const H = 1350;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;

  const gradient = ctx.createLinearGradient(0, 0, W, H);
  gradient.addColorStop(0, "#1a0533");
  gradient.addColorStop(0.55, "#3b0a4f");
  gradient.addColorStop(1, "#0d2818");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = "#1db954";
  ctx.fillRect(0, 0, W, 14);

  const pad = 80;
  ctx.fillStyle = "#ffffff";
  ctx.font = "700 44px system-ui, sans-serif";
  ctx.fillText("MONTHLY WRAPPED", pad, 130);
  ctx.font = "800 84px system-ui, sans-serif";
  ctx.fillText(truncate(ctx, monthLabel(month), W - pad * 2), pad, 225);

  ctx.fillStyle = "#1db954";
  ctx.font = "800 110px system-ui, sans-serif";
  ctx.fillText(data.minutes.toLocaleString(), pad, 365);
  ctx.fillStyle = "rgba(255,255,255,0.85)";
  ctx.font = "500 38px system-ui, sans-serif";
  ctx.fillText(
    `minutes listened · ${data.plays.toLocaleString()} plays` +
      (data.topGenre ? ` · top genre: ${data.topGenre}` : ""),
    pad,
    420,
  );

  const section = (title: string, lines: string[], startY: number): number => {
    ctx.fillStyle = "#1db954";
    ctx.font = "700 36px system-ui, sans-serif";
    ctx.fillText(title.toUpperCase(), pad, startY);
    ctx.fillStyle = "#ffffff";
    ctx.font = "600 42px system-ui, sans-serif";
    lines.slice(0, 5).forEach((line, i) => {
      ctx.fillText(
        truncate(ctx, `${i + 1}.  ${line}`, W - pad * 2),
        pad,
        startY + 62 + i * 58,
      );
    });
    return startY + 62 + Math.min(lines.length, 5) * 58;
  };

  let y = section(
    "Top tracks",
    data.tracks.map((t) => `${t.name} — ${t.artist}`),
    510,
  );
  y = section(
    "Top artists",
    data.artists.map((a) => a.name),
    y + 55,
  );

  ctx.fillStyle = "rgba(255,255,255,0.55)";
  ctx.font = "500 30px system-ui, sans-serif";
  ctx.fillText("YourSpotify", pad, H - 60);

  canvas.toBlob((blob) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `wrapped-${month}.png`;
    a.click();
    URL.revokeObjectURL(url);
  }, "image/png");
}

export default function MonthlyWrapped() {
  const currentMonth = useMemo(() => monthKey(new Date()), []);
  const [month, setMonth] = useState(currentMonth);
  const [data, setData] = useState<WrappedData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const [y, m] = month.split("-").map(Number);
    const start = new Date(y!, m! - 1, 1);
    const end = new Date(y!, m!, 1);
    setLoading(true);
    setError(null);

    const fromExistingEndpoints = async (): Promise<WrappedData> => {
      // Fallback: existing top endpoints with a month range.
      // total_duration_ms / total_count on each row cover the whole month.
      const [songsRes, artistsRes] = await Promise.all([
        api.getBestSongs(start, end, 5, 0),
        api.getBestArtists(start, end, 5, 0),
      ]);
      const songs = songsRes.data ?? [];
      const artists = (artistsRes.data ?? []).map((a, i) =>
        normalizeArtist(a, i),
      );
      const genreWeights = new Map<string, number>();
      artists.forEach((artist) => {
        (artist.genres ?? []).forEach((genre) => {
          genreWeights.set(
            genre,
            (genreWeights.get(genre) ?? 0) + (artist.count ?? 1),
          );
        });
      });
      return {
        tracks: songs.map((t, i) => normalizeTrack(t, i)),
        artists,
        minutes: Math.round((songs[0]?.total_duration_ms ?? 0) / 60000),
        plays: songs[0]?.total_count ?? 0,
        topGenre: [...genreWeights.entries()].sort(
          (a, b) => b[1] - a[1],
        )[0]?.[0],
      };
    };

    const fromWrappedEndpoint = async (): Promise<WrappedData> => {
      // Preferred: server-side wrapped (month in the user's timezone).
      // Shape: { totals: { minutes, count }, topTracks, topArtists,
      //          topGenre: { genre } | null, topGenres: [{ genre }] }
      const raw = rec(
        await featureGet("/spotify/monthly-wrapped", { year: y, month: m }),
      );
      const totals = rec(raw.totals);
      const topGenreRaw = raw.topGenre ?? arr(raw.topGenres)[0];
      return {
        tracks: arr(raw.topTracks ?? raw.tracks)
          .slice(0, 5)
          .map((t, i) => normalizeTrack(t, i)),
        artists: arr(raw.topArtists ?? raw.artists)
          .slice(0, 5)
          .map((a, i) => normalizeArtist(a, i)),
        minutes: Math.round(
          num(totals.minutes, raw.minutes) ??
            (num(totals.durationMs) ?? 0) / 60000,
        ),
        plays: num(totals.count, raw.plays, raw.count) ?? 0,
        topGenre: str(rec(topGenreRaw).genre, topGenreRaw, raw.genre),
      };
    };

    fromWrappedEndpoint()
      .catch(() => fromExistingEndpoints())
      .then((result) => {
        if (!cancelled) setData(result);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [month]);

  const hasData = data && (data.tracks.length > 0 || data.artists.length > 0);

  return (
    <div>
      <Header
        title="Monthly Wrapped"
        subtitle="Your month in music, ready to share"
        hideInterval
      />
      <div className={s.content}>
        <FeatureNav />
        <div className={s.toolbar}>
          <Button
            variant="outlined"
            onClick={() => setMonth(shiftMonth(month, -1))}>
            ← Prev
          </Button>
          <input
            className={s.monthInput}
            type="month"
            value={month}
            max={currentMonth}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            aria-label="Wrapped month"
          />
          <Button
            variant="outlined"
            disabled={month >= currentMonth}
            onClick={() => setMonth(shiftMonth(month, 1))}>
            Next →
          </Button>
          {hasData && (
            <Button
              variant="contained"
              startIcon={<Download />}
              onClick={() => downloadShareImage(month, data)}>
              Download share image
            </Button>
          )}
          <TopPlaylistButton defaultRange="month" defaultMonth={month} />
        </div>

        {loading && <Loader text={`Loading ${monthLabel(month)}…`} />}
        {error && !loading && <Alert severity="error">{error}</Alert>}
        {!loading && !error && data && !hasData && (
          <Text size="normal">
            No listening recorded in {monthLabel(month)} yet — pick another
            month.
          </Text>
        )}
        {!loading && hasData && (
          <>
            <div className={s.statGrid}>
              <div className={s.stat}>
                <div className={s.statValue}>
                  {data.minutes.toLocaleString()}
                </div>
                <div className={s.statLabel}>Minutes listened</div>
              </div>
              <div className={s.stat}>
                <div className={s.statValue}>{data.plays.toLocaleString()}</div>
                <div className={s.statLabel}>Tracks played</div>
              </div>
              {data.topGenre && (
                <div className={s.stat}>
                  <div className={s.statValue} style={{ fontSize: 22 }}>
                    {data.topGenre}
                  </div>
                  <div className={s.statLabel}>Top genre</div>
                </div>
              )}
            </div>
            <div className={s.grid2}>
              <TitleCard title="Top 5 tracks">
                <TrackList tracks={data.tracks} />
              </TitleCard>
              <TitleCard title="Top 5 artists">
                <ArtistList artists={data.artists} />
              </TitleCard>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
