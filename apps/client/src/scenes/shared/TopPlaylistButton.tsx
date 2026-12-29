import { PlaylistAdd } from "@mui/icons-material";
import {
  Alert,
  Button,
  FormControlLabel,
  Radio,
  RadioGroup,
} from "@mui/material";
import { useRef, useState } from "react";

import Dialog from "../../components/Dialog";
import LoadingButton from "../../components/LoadingButton";
import { useIsGuest } from "../../services/hooks/hooks";
import { errorMessage, featurePost, num, rec, str } from "./featureApi";

import shared from "./shared.module.css";
import s from "./TopPlaylistButton.module.css";

export type TopPlaylistRange =
  | "lastMonth"
  | "last6Months"
  | "allTime"
  | "month";

interface Selection {
  range: TopPlaylistRange;
  month?: string;
}

interface ExistingPlaylist {
  name?: string;
  playlistId?: string;
  /**
   * Tracks that would be put in the playlist. This is the *proposed*
   * count from the check, never the existing playlist's current size.
   */
  proposedTrackCount?: number;
}

interface CheckResult {
  exists: boolean;
  existing: ExistingPlaylist;
  proposedTrackCount?: number;
  /** Top tracks dropped for an invalid Spotify id. */
  skipped?: number;
}

interface PlaylistResult {
  name?: string;
  url?: string;
  trackCount?: number;
  skipped?: number;
  created?: boolean;
  recreated: boolean;
}

type Busy = "checking" | "creating" | "updating" | null;
type Phase = "check" | "create" | "update";

interface Notice {
  severity: "error" | "warning" | "info";
  text: string;
}

const RANGE_OPTIONS: { value: TopPlaylistRange; label: string }[] = [
  { value: "lastMonth", label: "Last month" },
  { value: "last6Months", label: "Last 6 months" },
  { value: "allTime", label: "All time" },
  { value: "month", label: "Specific month" },
];

/** Per-request timeout, so a hung request can never trap the dialog. */
const REQUEST_TIMEOUT_MS = 45_000;

const CONFLICT_CODES = new Set([
  "TOP_PLAYLIST_EXISTS",
  "TOP_PLAYLIST_CHANGED",
  "TOP_PLAYLIST_IN_PROGRESS",
]);

function currentMonthKey(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function isValidMonth(value: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value) && value <= currentMonthKey();
}

function rangeLabel(selection: Selection): string {
  if (selection.range === "month" && selection.month) {
    const [y, m] = selection.month.split("-").map(Number);
    const label = new Date(y!, m! - 1, 1).toLocaleDateString(undefined, {
      month: "long",
      year: "numeric",
    });
    return label;
  }
  return (
    RANGE_OPTIONS.find((option) => option.value === selection.range)?.label ??
    selection.range
  );
}

function selectionLabel(selection: Selection): string {
  const label = rangeLabel(selection);
  return selection.range === "month" ? label : label.toLowerCase();
}

function noPlaysMessage(selection: Selection): string {
  return (
    `No plays in YourSpotify for ${selectionLabel(selection)}, ` +
    "so there's nothing to put in a top playlist yet."
  );
}

function noValidTracksMessage(selection: Selection): string {
  return (
    `Every top track for ${selectionLabel(selection)} has an invalid ` +
    "Spotify id, so there's nothing that can be put in a top playlist yet."
  );
}

/**
 * Copy for a check proposing zero tracks. Zero proposed with some
 * skipped means plays exist but every top track's Spotify id is
 * invalid (the server's NO_VALID_TRACKS case), not that there are
 * no plays at all.
 */
function zeroProposedMessage(
  selection: Selection,
  skipped: number | undefined,
): string {
  return skipped !== undefined && skipped > 0
    ? noValidTracksMessage(selection)
    : noPlaysMessage(selection);
}

/**
 * POST the canonical top-playlist endpoint. This is the only path ever
 * called: there is deliberately no fallback retry against another path,
 * because a retried write could create a duplicate playlist.
 */
async function postTopPlaylist(
  body: Record<string, unknown>,
): Promise<unknown> {
  return featurePost("/spotify/playlists/top", body, {
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
}

function selectionBody(selection: Selection): Record<string, unknown> {
  return {
    range: selection.range,
    ...(selection.range === "month" ? { month: selection.month } : {}),
  };
}

async function fetchCheck(selection: Selection): Promise<CheckResult> {
  const raw = rec(
    await postTopPlaylist({ ...selectionBody(selection), mode: "check" }),
  );
  const playlist = rec(raw.playlist);
  // proposedTrackCount is the count that would be added; trackCount on a
  // check response means the same thing. Neither is the existing
  // playlist's current size, so neither is ever presented as such.
  const proposedTrackCount = num(raw.proposedTrackCount, raw.trackCount);
  return {
    exists: raw.exists === true,
    proposedTrackCount,
    skipped: num(raw.skipped),
    existing: {
      name: str(raw.name, playlist.name),
      playlistId: str(raw.playlistId, playlist.id, playlist.playlistId, raw.id),
      proposedTrackCount,
    },
  };
}

interface ErrorInfo {
  status?: number;
  code: string;
  serverMessage?: string;
  retryAfterSeconds?: number;
  timedOut: boolean;
  network: boolean;
}

function errorInfo(err: unknown): ErrorInfo {
  const anyErr = err as {
    code?: string;
    response?: {
      status?: number;
      data?: unknown;
      headers?: Record<string, unknown>;
    };
    message?: string;
  };
  const data = rec(anyErr?.response?.data);
  const retryAfterMs = num(data.retryAfterMs, data.retry_after_ms);
  const headerRetryAfter = anyErr?.response?.headers?.["retry-after"];
  const headerSeconds =
    typeof headerRetryAfter === "string" &&
    Number.isNaN(Number(headerRetryAfter))
      ? Math.max(0, (new Date(headerRetryAfter).getTime() - Date.now()) / 1000)
      : num(headerRetryAfter);
  return {
    status: anyErr?.response?.status,
    code: str(data.code) ?? "",
    serverMessage: str(data.message, data.error, data.detail),
    retryAfterSeconds:
      retryAfterMs !== undefined
        ? retryAfterMs / 1000
        : num(data.retryAfter, data.retry_after, headerSeconds),
    timedOut:
      anyErr?.code === "ECONNABORTED" ||
      anyErr?.code === "ETIMEDOUT" ||
      /timed?\s*out/i.test(anyErr?.message ?? ""),
    network:
      !anyErr?.response?.status && /network/i.test(anyErr?.message ?? ""),
  };
}

function formatWait(seconds: number): string {
  const rounded = Math.ceil(seconds);
  if (rounded < 90) {
    return `about ${rounded} ${rounded === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.ceil(rounded / 60);
  return `about ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/**
 * Neutral error copy: a failed or interrupted write is never described
 * as definitely not having happened, because the server may have
 * completed it before the failure reached us.
 */
function playlistErrorMessage(
  err: unknown,
  phase: Phase,
  selection: Selection,
): string {
  const info = errorInfo(err);

  if (info.timedOut) {
    if (phase === "check") {
      return (
        "Checking timed out. Close and reopen, or try again, to check " +
        "before making a top playlist."
      );
    }
    return (
      "Timed out — the playlist may still have been " +
      (phase === "update" ? "created or updated" : "created") +
      ". Reopen/check before trying again so you don't make a duplicate."
    );
  }
  if (
    info.status === 429 ||
    info.code === "RATE_LIMITED" ||
    /rate/i.test(info.code)
  ) {
    if (info.serverMessage) return info.serverMessage;
    return (
      "Spotify is rate-limiting requests right now. " +
      (info.retryAfterSeconds !== undefined && info.retryAfterSeconds > 0
        ? `Wait ${formatWait(info.retryAfterSeconds)} and try again.`
        : "Wait a minute and try again.")
    );
  }
  if (info.status === 403 || /scope|permission|auth/i.test(info.code)) {
    return (
      info.serverMessage ??
      "Spotify refused the playlist change — your login may be missing " +
        "playlist permission. Log out and back in to re-grant it, then " +
        "try again."
    );
  }
  if (info.status === 401) {
    return "Your session has expired. Log in again, then retry.";
  }
  if (info.code === "NO_PLAYS") {
    return noPlaysMessage(selection);
  }
  if (info.code === "NO_VALID_TRACKS") {
    return noValidTracksMessage(selection);
  }
  if (info.network) {
    if (phase === "check") {
      return "Couldn't reach the server while checking. Check your connection and try again.";
    }
    return (
      "Couldn't reach the server — the playlist may still have been " +
      (phase === "update" ? "created or updated" : "created") +
      ". Reopen/check before trying again so you don't make a duplicate."
    );
  }
  if (CONFLICT_CODES.has(info.code)) {
    // A conflict on the check itself: don't loop re-checking, just say
    // clearly to wait / check again before any write is attempted.
    return (
      `${conflictLead(info.code)} Press Make top playlist to check ` +
      "again before trying again."
    );
  }
  if (info.status === 404) {
    return "Top playlists are not available on the server yet.";
  }
  return info.serverMessage ?? errorMessage(err);
}

function isConflict(err: unknown): boolean {
  const info = errorInfo(err);
  return info.status === 409 || CONFLICT_CODES.has(info.code);
}

function conflictLead(code: string): string {
  switch (code) {
    case "TOP_PLAYLIST_EXISTS":
      return "A top playlist for this range already exists.";
    case "TOP_PLAYLIST_CHANGED":
      return "That top playlist changed since it was checked.";
    case "TOP_PLAYLIST_IN_PROGRESS":
      return "A top playlist for this range is already being made. Wait a moment before trying again.";
    default:
      return "That top playlist changed, or is already being made.";
  }
}

interface TopPlaylistButtonProps {
  /** Range preselected when the dialog opens. Defaults to last month. */
  defaultRange?: TopPlaylistRange;
  /** Month (YYYY-MM) preselected for the specific-month range. */
  defaultMonth?: string;
}

export default function TopPlaylistButton({
  defaultRange = "lastMonth",
  defaultMonth,
}: TopPlaylistButtonProps) {
  const isGuest = useIsGuest();
  const [open, setOpen] = useState(false);
  const [range, setRange] = useState<TopPlaylistRange>(defaultRange);
  const [month, setMonth] = useState(defaultMonth ?? currentMonthKey());
  const [busy, setBusy] = useState<Busy>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [existing, setExisting] = useState<ExistingPlaylist | null>(null);
  const [pendingSelection, setPendingSelection] = useState<Selection | null>(
    null,
  );
  const [result, setResult] = useState<PlaylistResult | null>(null);
  // State updates are async; the ref is the actual double-submit guard.
  const busyRef = useRef(false);
  // Bumped whenever the dialog is opened or closed, so a request that
  // settles after the user escaped the dialog cannot write its result
  // into a later, unrelated opening. The busy guard itself is only
  // released when the request settles (or times out), so escaping and
  // reopening cannot start a second, duplicate write.
  const generationRef = useRef(0);

  if (isGuest) {
    return null;
  }

  const monthInvalid = range === "month" && !isValidMonth(month);

  const openDialog = () => {
    // Reset to the page's defaults each open, so e.g. the Wrapped button
    // always starts on the month currently being viewed.
    generationRef.current += 1;
    setRange(defaultRange);
    setMonth(defaultMonth ?? currentMonthKey());
    setNotice(null);
    setExisting(null);
    setPendingSelection(null);
    setResult(null);
    setOpen(true);
  };

  // Always escapable, even mid-request: closing never cancels the
  // request, but the user is never trapped in the modal either.
  const closeDialog = () => {
    generationRef.current += 1;
    setOpen(false);
  };

  const applyResult = (raw: Record<string, unknown>) => {
    const playlist = rec(raw.playlist);
    const id = str(raw.playlistId, playlist.id, playlist.playlistId, raw.id);
    setResult({
      name: str(raw.name, playlist.name),
      url:
        str(raw.url, raw.externalUrl, raw.spotifyUrl, playlist.url) ??
        (id ? `https://open.spotify.com/playlist/${id}` : undefined),
      trackCount: num(raw.trackCount, playlist.trackCount, raw.added),
      skipped: num(raw.skipped),
      created: typeof raw.created === "boolean" ? raw.created : undefined,
      recreated: raw.recreated === true,
    });
    setExisting(null);
    setPendingSelection(null);
    setNotice(null);
  };

  /**
   * A 409 on a write means the world changed since the check (or a write
   * is already running). Re-run the check and re-prompt from fresh state
   * instead of retrying blindly, which could silently duplicate.
   */
  const handleConflict = async (
    err: unknown,
    selection: Selection,
    generation: number,
  ) => {
    const lead = conflictLead(errorInfo(err).code);
    setBusy("checking");
    let check: CheckResult;
    try {
      check = await fetchCheck(selection);
    } catch {
      if (generation !== generationRef.current) return;
      setExisting(null);
      setPendingSelection(null);
      setNotice({
        severity: "error",
        text:
          `${lead} Re-checking didn't finish, so close and reopen, or ` +
          "press Make top playlist to check again before trying again — " +
          "that way you don't make a duplicate.",
      });
      return;
    }
    if (generation !== generationRef.current) return;

    if (check.proposedTrackCount === 0) {
      setExisting(null);
      setPendingSelection(null);
      setNotice({
        severity: "warning",
        text: zeroProposedMessage(selection, check.skipped),
      });
      return;
    }
    if (check.exists) {
      setPendingSelection(selection);
      setExisting(check.existing);
      setNotice({
        severity: "warning",
        text: `${lead} Review the current playlist below and choose again.`,
      });
      return;
    }
    setExisting(null);
    setPendingSelection(null);
    setNotice({
      severity: "warning",
      text:
        `${lead} On re-check, no saved top playlist was found for this ` +
        "range. Press Make top playlist to check again before creating one.",
    });
  };

  const runWrite = async (
    selection: Selection,
    mode: "create" | "update",
    options: { forceNew?: boolean; expectedPlaylistId?: string | null },
    generation: number,
  ) => {
    setBusy(mode === "update" ? "updating" : "creating");
    try {
      const raw = rec(
        await postTopPlaylist({
          ...selectionBody(selection),
          mode,
          // Only an explicit "Make new" from the existing-playlist
          // prompt forces a new playlist; a plain create after a
          // check that found nothing sends no force flag at all.
          ...(mode === "create" && options.forceNew ? { forceNew: true } : {}),
          // Always send the id the check saw whenever one is
          // provided — including null for "check saw none" — so the
          // server can 409 instead of writing if the mapping moved
          // since that check. Omitting it would skip that guard.
          ...(options.expectedPlaylistId !== undefined
            ? { expectedPlaylistId: options.expectedPlaylistId }
            : {}),
        }),
      );
      if (generation !== generationRef.current) return;
      applyResult(raw);
    } catch (err) {
      if (generation !== generationRef.current) return;
      if (isConflict(err)) {
        await handleConflict(err, selection, generation);
        return;
      }
      setNotice({
        severity: "error",
        text: playlistErrorMessage(err, mode, selection),
      });
    }
  };

  const submit = async () => {
    if (busyRef.current || monthInvalid) return;
    const selection: Selection =
      range === "month" ? { range, month } : { range };
    const generation = generationRef.current;
    busyRef.current = true;
    setBusy("checking");
    setNotice(null);
    try {
      let check: CheckResult;
      try {
        check = await fetchCheck(selection);
      } catch (err) {
        if (generation !== generationRef.current) return;
        setNotice({
          severity: "error",
          text: playlistErrorMessage(err, "check", selection),
        });
        return;
      }
      if (generation !== generationRef.current) return;

      if (check.proposedTrackCount === 0) {
        // Nothing to put in a playlist: stop here, no create call.
        setExisting(null);
        setPendingSelection(null);
        setNotice({
          severity: "warning",
          text: zeroProposedMessage(selection, check.skipped),
        });
        return;
      }
      if (check.exists) {
        // Never silently duplicate: ask update vs new first.
        setPendingSelection(selection);
        setExisting(check.existing);
        return;
      }
      // The check found no existing playlist: say so explicitly
      // (null) so a mapping appearing since the check 409s instead
      // of this create silently duplicating it.
      await runWrite(
        selection,
        "create",
        { expectedPlaylistId: null },
        generation,
      );
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const confirmExisting = async (mode: "create" | "update") => {
    if (busyRef.current || !pendingSelection || !existing) return;
    const selection = pendingSelection;
    const generation = generationRef.current;
    busyRef.current = true;
    setNotice(null);
    try {
      if (mode === "update" && !existing.playlistId) {
        // Without the checked playlist's id an update cannot prove it
        // is changing the playlist the user just saw, so re-check and
        // re-prompt instead of sending an unguarded update.
        setBusy("checking");
        try {
          const check = await fetchCheck(selection);
          if (generation !== generationRef.current) return;
          if (check.proposedTrackCount === 0) {
            setExisting(null);
            setPendingSelection(null);
            setNotice({
              severity: "warning",
              text: zeroProposedMessage(selection, check.skipped),
            });
          } else if (check.exists) {
            setExisting(check.existing);
            setNotice({
              severity: "warning",
              text: "That top playlist changed since it was checked. Review the current playlist below and choose again.",
            });
          } else {
            setExisting(null);
            setPendingSelection(null);
            setNotice({
              severity: "warning",
              text: "On re-check, no saved top playlist was found for this range. Press Make top playlist to check again before creating one.",
            });
          }
        } catch (err) {
          if (generation !== generationRef.current) return;
          setNotice({
            severity: "error",
            text: playlistErrorMessage(err, "check", selection),
          });
        }
        return;
      }
      await runWrite(
        selection,
        mode,
        mode === "create"
          ? { forceNew: true, expectedPlaylistId: existing.playlistId ?? null }
          : { expectedPlaylistId: existing.playlistId },
        generation,
      );
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const successMessage = result
    ? `Playlist ${result.name ? `“${result.name}” ` : ""}${
        result.recreated
          ? "recreated (the old one was gone, so a new playlist was made)"
          : result.created === true
            ? "created"
            : result.created === false
              ? "updated"
              : "is ready"
      }` +
      (result.trackCount !== undefined
        ? ` — it now has ${result.trackCount} ${
            result.trackCount === 1 ? "track" : "tracks"
          }`
        : "") +
      (result.skipped !== undefined && result.skipped > 0
        ? ` (${result.skipped} skipped)`
        : "") +
      "."
    : "";

  return (
    <>
      <Button
        size="small"
        variant="contained"
        startIcon={<PlaylistAdd />}
        onClick={openDialog}>
        Make top playlist
      </Button>
      <Dialog
        open={open}
        onClose={closeDialog}
        title="Make top playlist"
        maxWidth="sm"
        fullWidth>
        <div className={s.body}>
          {notice && <Alert severity={notice.severity}>{notice.text}</Alert>}

          {result ? (
            <>
              <Alert severity="success">
                {successMessage}{" "}
                {result.url && (
                  <a href={result.url} target="_blank" rel="noreferrer">
                    Open in Spotify
                  </a>
                )}
              </Alert>
              <div className={s.actions}>
                <Button onClick={openDialog}>Make another</Button>
                <Button variant="contained" onClick={closeDialog}>
                  Done
                </Button>
              </div>
            </>
          ) : existing && pendingSelection ? (
            <>
              <p className={s.text}>
                You already have a top playlist for{" "}
                {selectionLabel(pendingSelection)}
                {existing.name ? <> — “{existing.name}”</> : ""}.{" "}
                {existing.proposedTrackCount !== undefined
                  ? `${existing.proposedTrackCount} ${
                      existing.proposedTrackCount === 1 ? "track" : "tracks"
                    } would be added. `
                  : ""}
                Update it with your current{" "}
                {existing.proposedTrackCount === undefined
                  ? "top 50"
                  : existing.proposedTrackCount === 1
                    ? "top track"
                    : `top ${existing.proposedTrackCount}`}
                , or make a new playlist?
              </p>
              <div className={s.actions}>
                <Button onClick={closeDialog}>Cancel</Button>
                <LoadingButton
                  loading={busy === "creating"}
                  disabled={busy !== null}
                  variant="outlined"
                  onClick={() => confirmExisting("create")}>
                  Make new
                </LoadingButton>
                <LoadingButton
                  loading={busy === "updating"}
                  disabled={busy !== null}
                  variant="contained"
                  onClick={() => confirmExisting("update")}>
                  Update existing
                </LoadingButton>
              </div>
            </>
          ) : (
            <>
              <p className={s.text}>
                Up to your top 50 tracks for the range you pick, as a private
                Spotify playlist.
              </p>
              <RadioGroup
                aria-label="Playlist range"
                value={range}
                onChange={(e) => setRange(e.target.value as TopPlaylistRange)}>
                {RANGE_OPTIONS.map((option) => (
                  <FormControlLabel
                    key={option.value}
                    value={option.value}
                    control={<Radio />}
                    label={option.label}
                    disabled={busy !== null}
                  />
                ))}
              </RadioGroup>
              {range === "month" && (
                <div className={s.monthRow}>
                  <input
                    className={shared.monthInput}
                    type="month"
                    value={month}
                    max={currentMonthKey()}
                    disabled={busy !== null}
                    onChange={(e) => setMonth(e.target.value)}
                    aria-label="Playlist month"
                  />
                  {monthInvalid && (
                    <span className={s.hint}>
                      Pick a month up to the current one.
                    </span>
                  )}
                </div>
              )}
              <div className={s.actions}>
                <Button onClick={closeDialog}>Cancel</Button>
                <LoadingButton
                  loading={busy !== null}
                  disabled={monthInvalid}
                  variant="contained"
                  onClick={submit}>
                  {busy === "checking"
                    ? "Checking…"
                    : busy === "creating"
                      ? "Creating…"
                      : busy === "updating"
                        ? "Updating…"
                        : "Make top playlist"}
                </LoadingButton>
              </div>
            </>
          )}

          {busy !== null && !result && (
            <span className={s.hint}>
              This can take a while. Closing this dialog doesn&apos;t cancel the
              request — reopen and check before trying again.
            </span>
          )}
        </div>
      </Dialog>
    </>
  );
}
