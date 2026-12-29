import {
  CircularProgress,
  FormControl,
  InputLabel,
  LinearProgress,
  MenuItem,
  Select,
} from "@mui/material";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSelector } from "react-redux";

import Text from "../../../components/Text";
import TitleCard from "../../../components/TitleCard";
import { api } from "../../../services/apis/api";
import { selectImportStates } from "../../../services/redux/modules/import/selector";
import { getImports } from "../../../services/redux/modules/import/thunk";
import { ImporterStateType } from "../../../services/redux/modules/import/types";
import { useAppDispatch } from "../../../services/redux/tools";
import FullPrivacy from "./FullPrivacy";
import ImportHistory from "./ImportHistory";
import Privacy from "./Privacy";

import s from "./index.module.css";

const ImportTypeToComponent: Record<ImporterStateType, any> = {
  privacy: { label: "Account data", component: Privacy },
  "full-privacy": {
    label: "Extended streaming history",
    component: FullPrivacy,
  },
};

const REFRESH_IF_RUNNING_INTERVAL = 2000;
// Enrichment runs in the background at batch pacing; polling faster
// than this only loads the server. Parked tracks (Spotify could not
// find them, weekly retry) do not keep the poll alive on their own.
const ENRICHMENT_REFRESH_INTERVAL = 45000;
const ENRICHMENT_ERROR_RETRY_INTERVAL = 60000;

// "14:30" today, "30 Dec 14:30" on another day (a daily-budget or
// rate-limit pause can run past midnight; a bare time would mislead).
const formatPausedUntil = (pausedUntil: string): string => {
  const until = new Date(pausedUntil);
  const time = until.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const now = new Date();
  const isToday =
    until.getFullYear() === now.getFullYear() &&
    until.getMonth() === now.getMonth() &&
    until.getDate() === now.getDate();
  return isToday
    ? time
    : `${until.toLocaleDateString([], {
        day: "numeric",
        month: "short",
      })} ${time}`;
};

const pauseReasonLabel = (pauseReason: string | null): string => {
  switch (pauseReason) {
    case "rate-limit-gate":
      return " (Spotify rate limit)";
    case "user-quiet":
      return " (your clicks go first)";
    case "daily-budget":
      return " (daily quota budget)";
    case "hourly-budget":
      return " (hourly quota budget)";
    default:
      return " (quota budget)";
  }
};

export default function Importer() {
  const dispatch = useAppDispatch();
  const imports = useSelector(selectImportStates);
  const [importType, setImportType] = useState<ImporterStateType>(
    ImporterStateType.privacy,
  );
  // Tracks/artists imported file-first that are still waiting for the
  // background worker to fetch their Spotify details (cover art,
  // genres, real album). Parked = Spotify could not find them; they
  // retry on a long interval and are shown separately. Null until
  // first fetched.
  const [enrichment, setEnrichment] = useState<{
    waiting: number;
    parked: number;
    pendingArtists: number;
    pausedUntil: string | null;
    pauseReason: string | null;
    batchSize: number;
    intervalSeconds: number;
  } | null>(null);

  // eslint-disable-next-line react-no-manual-memo/no-hook-memo
  const fetch = useCallback(
    (force = false) => dispatch(getImports(force)).catch(console.error),
    [dispatch],
  );

  useEffect(() => {
    fetch().catch(console.error);
  }, [fetch]);

  const running = imports?.find((st) => st.status === "progress");
  const Component = importType
    ? ImportTypeToComponent[importType].component
    : null;

  const isAtLeastOneImportRunning = Boolean(running);

  useEffect(() => {
    let cancelled = false;
    let timer: NodeJS.Timeout | undefined;
    function schedule(delay: number) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fetchStatus().catch(console.error);
      }, delay);
    }
    async function fetchStatus() {
      // Pause while the tab is hidden; visibilitychange resumes.
      if (document.visibilityState === "hidden") {
        return;
      }
      try {
        const { data } = await api.getEnrichmentStatus();
        if (cancelled) {
          return;
        }
        setEnrichment({
          waiting: data.waiting,
          parked: data.parked,
          pendingArtists: data.pendingArtists,
          pausedUntil: data.pausedUntil,
          pauseReason: data.pauseReason,
          batchSize: data.batchSize,
          intervalSeconds: data.intervalSeconds,
        });
        if (
          data.waiting > 0 ||
          data.pendingArtists > 0 ||
          isAtLeastOneImportRunning
        ) {
          schedule(ENRICHMENT_REFRESH_INTERVAL);
        }
      } catch (error) {
        // Status line is informational only; never break Settings.
        // Retry on a slower interval instead of giving up silently.
        console.error(error);
        if (!cancelled) {
          schedule(ENRICHMENT_ERROR_RETRY_INTERVAL);
        }
      }
    }
    function onVisibilityChange() {
      if (document.visibilityState === "visible" && !cancelled) {
        fetchStatus().catch(console.error);
      }
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    fetchStatus().catch(console.error);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [isAtLeastOneImportRunning]);

  const timeout = useRef<NodeJS.Timeout | undefined>(undefined);

  useEffect(() => {
    if (!isAtLeastOneImportRunning) {
      return;
    }
    async function refresh() {
      await fetch(true).catch(console.error);
      timeout.current = setTimeout(refresh, REFRESH_IF_RUNNING_INTERVAL);
    }

    timeout.current = setTimeout(async () => {
      await refresh();
    }, REFRESH_IF_RUNNING_INTERVAL);

    return () => clearTimeout(timeout.current);
  }, [fetch, isAtLeastOneImportRunning]);

  if (!imports) {
    return <CircularProgress />;
  }

  return (
    <TitleCard title="Import data">
      <div>
        {running && (
          <div>
            <Text className={s.progress} size="normal">
              Importing {running.current} of {running.total}
            </Text>
            <LinearProgress
              style={{ width: "100%" }}
              variant="determinate"
              value={(running.current / running.total) * 100}
            />
          </div>
        )}
      </div>
      {enrichment !== null &&
        (enrichment.waiting > 0 || enrichment.pendingArtists > 0) && (
          <Text className={s.progress} size="normal" greyed>
            {enrichment.waiting} {enrichment.waiting === 1 ? "track" : "tracks"}
            {enrichment.pendingArtists > 0 &&
              ` and ${enrichment.pendingArtists} ${
                enrichment.pendingArtists === 1 ? "artist" : "artists"
              }`}{" "}
            waiting for Spotify details
            {enrichment.pausedUntil
              ? ` — paused until ${formatPausedUntil(
                  enrichment.pausedUntil,
                )}${pauseReasonLabel(enrichment.pauseReason)}`
              : ` — fetching ${enrichment.batchSize} every ${Math.round(
                  enrichment.intervalSeconds / 60,
                )} min so your clicks and polling keep priority`}
          </Text>
        )}
      {enrichment !== null && enrichment.parked > 0 && (
        <Text className={s.progress} size="normal" greyed>
          {enrichment.parked} {enrichment.parked === 1 ? "track" : "tracks"}{" "}
          could not be found on Spotify and will be retried later
        </Text>
      )}
      {!running && (
        <div>
          <FormControl className={s.selectimport}>
            <InputLabel id="import-type-select">Import type</InputLabel>
            <Select
              labelId="import-type-select"
              value={importType}
              label="Import type"
              onChange={(ev) =>
                setImportType(ev.target.value as ImporterStateType)
              }>
              {Object.values(ImporterStateType).map((typ) => (
                <MenuItem value={typ} key={typ}>
                  {ImportTypeToComponent[typ].label}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          {Component && <Component />}
        </div>
      )}
      {imports.length > 0 && <ImportHistory />}
    </TitleCard>
  );
}
