import { Alert } from "@mui/material";
import { useEffect, useMemo, useState } from "react";

import Header from "../../components/Header";
import Loader from "../../components/Loader";
import Text from "../../components/Text";
import TitleCard from "../../components/TitleCard";
import {
  arr,
  errorMessage,
  featureGet,
  formatDate,
  formatDurationMs,
  formatHour,
  num,
  rec,
  str,
} from "../shared/featureApi";
import FeatureNav from "../shared/FeatureNav";

import s from "../shared/shared.module.css";

interface StreakData {
  /** Map of YYYY-MM-DD -> plays that day */
  perDay: Map<string, number>;
  currentStreak?: number;
  longestStreak?: number;
  longestSessionMs?: number;
  longestSessionDetail?: string;
  mostListenedHour?: number;
}

function dayKey(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parsePerDay(raw: unknown): Map<string, number> {
  const map = new Map<string, number>();
  const container = rec(raw);
  const source =
    container.days ??
    container.perDay ??
    container.daily ??
    container.calendar ??
    container.heatmap ??
    container.counts ??
    raw;
  if (Array.isArray(source)) {
    source.forEach((entry) => {
      const e = rec(entry);
      const date = str(e.date, e.day, e._id, e.id);
      const count = num(e.count, e.plays, e.total, e.value) ?? 0;
      if (date) map.set(date.slice(0, 10), count);
    });
  } else if (source && typeof source === "object") {
    Object.entries(source as Record<string, unknown>).forEach(
      ([date, value]) => {
        const count =
          typeof value === "number"
            ? value
            : (num(rec(value).count, rec(value).plays) ?? 0);
        map.set(date.slice(0, 10), count);
      },
    );
  }
  return map;
}

function computeStreaks(perDay: Map<string, number>) {
  const active = new Set(
    [...perDay.entries()].filter(([, c]) => c > 0).map(([d]) => d),
  );
  let longest = 0;
  let run = 0;
  const sorted = [...active].sort();
  let prev: Date | null = null;
  sorted.forEach((key) => {
    const date = new Date(`${key}T12:00:00`);
    run = prev && date.getTime() - prev.getTime() === 86400000 ? run + 1 : 1;
    longest = Math.max(longest, run);
    prev = date;
  });
  // Current streak may end today or yesterday (today not over yet).
  let current = 0;
  const cursor = new Date();
  if (!active.has(dayKey(cursor))) cursor.setDate(cursor.getDate() - 1);
  while (active.has(dayKey(cursor))) {
    current += 1;
    cursor.setDate(cursor.getDate() - 1);
  }
  return { current, longest };
}

function parseStreaks(raw: unknown): StreakData {
  const r = rec(raw);
  const perDay = parsePerDay(raw);
  const computed = computeStreaks(perDay);

  const session = rec(r.longestSession ?? r.longest_session);
  const longestSessionMs = num(
    r.longestSessionMs,
    r.longestSession,
    session.durationMs,
    session.duration_ms,
    session.lengthMs,
    session.duration,
    session.sessionLength,
  );
  const sessionTracks = num(
    session.trackCount,
    session.tracks,
    session.count,
    arr(session.trackIds).length || undefined,
  );
  const sessionDate = str(session.date, session.startedAt, session.start);

  const hourRaw = r.mostListenedHour ?? r.most_listened_hour ?? r.topHour;
  const mostListenedHour = num(hourRaw, rec(hourRaw).hour, rec(hourRaw)._id);

  return {
    perDay,
    // Server shape: currentStreak/longestStreak are { days, startDate, endDate }
    currentStreak:
      num(
        rec(r.currentStreak).days,
        r.currentStreak,
        rec(r.current).days,
        r.current,
      ) ?? computed.current,
    longestStreak:
      num(
        rec(r.longestStreak).days,
        r.longestStreak,
        r.bestStreak,
        rec(r.longest).days,
        r.longest,
      ) ?? computed.longest,
    longestSessionMs,
    longestSessionDetail: [
      sessionTracks ? `${sessionTracks} tracks` : undefined,
      sessionDate ? formatDate(sessionDate) : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    mostListenedHour,
  };
}

const LEVELS = [0, 0.25, 0.45, 0.7, 1];

function cellColor(count: number, max: number): string | undefined {
  if (count <= 0) return undefined;
  const ratio = max > 0 ? count / max : 1;
  const level = ratio <= 0.25 ? 1 : ratio <= 0.5 ? 2 : ratio <= 0.75 ? 3 : 4;
  return `rgba(29, 185, 84, ${LEVELS[level]})`;
}

export default function Streaks() {
  const [data, setData] = useState<StreakData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    featureGet("/spotify/streaks")
      .then((raw) => {
        if (!cancelled) setData(parseStreaks(raw));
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
  }, []);

  const cells = useMemo(() => {
    if (!data) return [];
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    // Start on the Monday 52 weeks before this week (GitHub-style columns).
    const start = new Date(today);
    const mondayOffset = (today.getDay() + 6) % 7;
    start.setDate(today.getDate() - mondayOffset - 52 * 7);
    const max = Math.max(0, ...data.perDay.values());
    const out: { key: string; count: number; future: boolean }[] = [];
    for (let i = 0; i < 53 * 7; i += 1) {
      const date = new Date(start);
      date.setDate(start.getDate() + i);
      const key = dayKey(date);
      out.push({ key, count: data.perDay.get(key) ?? 0, future: date > today });
    }
    return out.map((c) => ({
      ...c,
      color: cellColor(c.count, max),
      title: `${formatDate(`${c.key}T12:00:00`)}: ${c.count} ${c.count === 1 ? "play" : "plays"}`,
    }));
  }, [data]);

  const activeDays = data
    ? [...data.perDay.values()].filter((c) => c > 0).length
    : 0;

  return (
    <div>
      <Header
        title="Streaks"
        subtitle="How consistently you've been listening"
        hideInterval
      />
      <div className={s.content}>
        <FeatureNav />
        {loading && <Loader text="Loading your streaks…" />}
        {error && !loading && <Alert severity="error">{error}</Alert>}
        {!loading && !error && data && (
          <>
            <div className={s.statGrid}>
              <div className={s.stat}>
                <div className={s.statValue}>
                  {data.currentStreak ?? 0}
                  {(data.currentStreak ?? 0) > 0 ? " 🔥" : ""}
                </div>
                <div className={s.statLabel}>Current streak (days)</div>
              </div>
              <div className={s.stat}>
                <div className={s.statValue}>{data.longestStreak ?? 0}</div>
                <div className={s.statLabel}>Longest streak (days)</div>
              </div>
              {data.longestSessionMs !== undefined && (
                <div className={s.stat}>
                  <div className={s.statValue}>
                    {formatDurationMs(data.longestSessionMs)}
                  </div>
                  <div className={s.statLabel}>
                    Longest session
                    {data.longestSessionDetail
                      ? ` · ${data.longestSessionDetail}`
                      : ""}
                  </div>
                </div>
              )}
              {data.mostListenedHour !== undefined && (
                <div className={s.stat}>
                  <div className={s.statValue}>
                    {formatHour(data.mostListenedHour)}
                  </div>
                  <div className={s.statLabel}>Most-listened hour</div>
                </div>
              )}
              <div className={s.stat}>
                <div className={s.statValue}>{activeDays}</div>
                <div className={s.statLabel}>Days with listening</div>
              </div>
            </div>

            <TitleCard title="Last 12 months">
              {activeDays === 0 ? (
                <Text size="normal">
                  No listening days recorded yet — your heatmap will fill in as
                  you listen.
                </Text>
              ) : (
                <>
                  <div className={s.heatmapWrap}>
                    <div className={s.heatmap}>
                      {cells.map((cell) => (
                        <div
                          key={cell.key}
                          className={`${s.cell} ${cell.future ? s.cellFuture : ""}`}
                          style={
                            cell.color ? { background: cell.color } : undefined
                          }
                          title={cell.title}
                        />
                      ))}
                    </div>
                  </div>
                  <div className={s.legend}>
                    Less
                    {LEVELS.map((level) => (
                      <span
                        key={level}
                        className={s.cell}
                        style={
                          level
                            ? { background: `rgba(29, 185, 84, ${level})` }
                            : undefined
                        }
                      />
                    ))}
                    More
                  </div>
                </>
              )}
            </TitleCard>
          </>
        )}
      </div>
    </div>
  );
}
