import { getWithDefault } from "../tools/env";

/**
 * Pacing / priority policy for deferred enrichment.
 *
 * Live evidence (29 Dec 2026): one enrichment call with 100 track ids
 * returned 429 QUOTA_EXCEEDED with Retry-After ~1h44m, and a user
 * playlist write straight afterwards also 429'd. In development mode a
 * batch call appears to cost roughly one quota unit PER ID, so the old
 * "100 tracks every ~35s" pacing could burn ~10k units/hour and lock
 * the user (and the poller) out for hours. Cai's approved fix: small,
 * slow enrichment; his clicks get priority.
 *
 * The mechanism, concretely:
 * - Tiny batches (default 5 ids) spaced minutes apart (default 4min),
 *   one batch call per worker pass. At defaults that is at most
 *   15 batches/hour = 75 ids/hour of enrichment quota, comparable to
 *   the poller's ~60 single calls/hour, instead of ~100x that.
 * - A rolling budget cap on enrichment quota units (ids attempted,
 *   counting poison-bisect sub-calls and single-id fallbacks too):
 *   default 90/hour and 1200/day. The hourly cap is the binding one
 *   when bisect/fallback retries add extra calls; the daily cap stops
 *   a full day of background work from eating the whole quota even if
 *   every hour stays under the hourly cap. Budget state is in-memory:
 *   a restart resets it, which is acceptable because the batch size +
 *   spacing alone bound the first hour after a restart to ~75 units.
 * - User priority: discrete user actions (playlist create/update,
 *   manual refresh, genuine login, play) stamp
 *   `lastUserActionAt`; enrichment refuses to start a pass or any
 *   sub-call until a quiet period (default 2min) has passed since the
 *   last stamp. Combined with the existing queue tiers (enrichment is
 *   "low", poller "normal", login/now-playing "high") and the shared
 *   429 gate, enrichment can never queue ahead of a click, and it
 *   stops spending quota around clicks so the click's own calls have
 *   headroom. Note the honest limit: a batch already in flight when a
 *   click lands still completes — that is at most 5 units, and the
 *   click queues ahead of everything enrichment does next.
 *   Now-playing deliberately does NOT stamp the quiet period: its
 *   page polls every ~15s, so stamping would pause enrichment
 *   indefinitely while the page is open. Its "high" queue tier
 *   already puts it ahead of enrichment. Likewise the
 *   unauthenticated OAuth initiation route does not stamp, and the
 *   callback stamps only after a successful code exchange and /me
 *   fetch — state alone can be minted by anyone, so stray hits with
 *   a garbage code cannot starve enrichment.
 *
 * All knobs are env vars (see tools/env.ts and README):
 *   ENRICHMENT_BATCH_SIZE          default 5    (1..10)
 *   ENRICHMENT_INTERVAL_SECONDS    default 240  (60..3600)
 *   ENRICHMENT_HOURLY_BUDGET       default 90   (units/hour)
 *   ENRICHMENT_DAILY_BUDGET        default 1200 (units/day)
 *   ENRICHMENT_USER_QUIET_SECONDS  default 120  (0..3600)
 */

export interface EnrichmentPacingConfig {
  batchSize: number;
  intervalMs: number;
  hourlyBudget: number;
  dailyBudget: number;
  userQuietMs: number;
}

/**
 * Effective batch size: a configured batch larger than a budget
 * could never fit that budget's window, so enrichment would pause
 * permanently. Clamp the batch to the smaller budget instead (env
 * validation keeps every value >= 1, so the result is >= 1).
 * Settings reports this effective size.
 */
export const effectiveEnrichmentBatchSize = (
  batchSize: number,
  hourlyBudget: number,
  dailyBudget: number,
): number => Math.min(batchSize, hourlyBudget, dailyBudget);

const configuredHourlyBudget = getWithDefault("ENRICHMENT_HOURLY_BUDGET", 90);
const configuredDailyBudget = getWithDefault("ENRICHMENT_DAILY_BUDGET", 1200);

export const enrichmentPacingConfig: EnrichmentPacingConfig = {
  batchSize: effectiveEnrichmentBatchSize(
    getWithDefault("ENRICHMENT_BATCH_SIZE", 5),
    configuredHourlyBudget,
    configuredDailyBudget,
  ),
  intervalMs: getWithDefault("ENRICHMENT_INTERVAL_SECONDS", 240) * 1000,
  hourlyBudget: configuredHourlyBudget,
  dailyBudget: configuredDailyBudget,
  userQuietMs: getWithDefault("ENRICHMENT_USER_QUIET_SECONDS", 120) * 1000,
};

export type EnrichmentPauseReason =
  | "user-quiet"
  | "hourly-budget"
  | "daily-budget";

export interface EnrichmentAllowance {
  allowed: boolean;
  /** Ms until enrichment may spend again (0 when allowed). */
  waitMs: number;
  reason?: EnrichmentPauseReason;
}

/**
 * The pause Settings should report: whichever runs longest, the
 * shared Spotify rate-limit gate or the pacing allowance
 * (user-quiet / budget), with that pause's reason. Reporting the
 * gate unconditionally understates a longer quiet/budget pause.
 */
export const resolveEnrichmentPause = (
  gateUntilMs: number,
  allowance: EnrichmentAllowance,
  now: number,
): {
  pausedUntilMs: number | null;
  pauseReason: "rate-limit-gate" | EnrichmentPauseReason | null;
} => {
  const allowanceUntilMs = allowance.allowed ? 0 : now + allowance.waitMs;
  const pausedUntilMs = Math.max(gateUntilMs, allowanceUntilMs);
  if (pausedUntilMs <= now) {
    return { pausedUntilMs: null, pauseReason: null };
  }
  return {
    pausedUntilMs,
    pauseReason:
      gateUntilMs >= allowanceUntilMs
        ? "rate-limit-gate"
        : (allowance.reason ?? null),
  };
};

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

interface SpendRecord {
  at: number;
  units: number;
}

/**
 * Stateful pacer: user-action stamps + rolling budget windows.
 * Pure with respect to time (every method takes `now`), so the fixture
 * script can drive it with a fake clock.
 */
export class EnrichmentPacer {
  private lastUserActionAt = 0;
  private userQuietUntil = 0;
  private spend: SpendRecord[] = [];

  constructor(private readonly config: EnrichmentPacingConfig) {}

  /**
   * Stamp a discrete user-initiated Spotify action. Enrichment
   * pauses for the configured quiet period from `now`. Repeated
   * actions extend the pause; it never shortens. Polling callers
   * (now-playing, the background poller) must not stamp this.
   */
  noteUserAction(now: number) {
    this.lastUserActionAt = now;
    this.userQuietUntil = Math.max(
      this.userQuietUntil,
      now + this.config.userQuietMs,
    );
  }

  lastUserAction(): number {
    return this.lastUserActionAt;
  }

  /** Epoch ms until which the user-quiet pause runs (0/past = none). */
  quietUntil(): number {
    return this.userQuietUntil;
  }

  private prune(now: number) {
    const cutoff = now - DAY_MS;
    this.spend = this.spend.filter((record) => record.at > cutoff);
  }

  private windowUsage(now: number, windowMs: number): number {
    return this.spend
      .filter((record) => record.at > now - windowMs)
      .reduce((sum, record) => sum + record.units, 0);
  }

  /**
   * When enough budget frees up for `units` more in one window: walk
   * the window's spend oldest-first until the excess has expired.
   */
  private budgetWaitMs(
    now: number,
    windowMs: number,
    budget: number,
    units: number,
  ): number {
    const inWindow = this.spend
      .filter((record) => record.at > now - windowMs)
      .sort((a, b) => a.at - b.at);
    let usage = inWindow.reduce((sum, record) => sum + record.units, 0);
    if (usage + units <= budget) {
      return 0;
    }
    for (const record of inWindow) {
      usage -= record.units;
      if (usage + units <= budget) {
        return Math.max(0, record.at + windowMs - now);
      }
    }
    // Even an empty window cannot fit this request (units > budget):
    // wait for the window to clear entirely. The effective batch
    // size is clamped to both budgets (see
    // effectiveEnrichmentBatchSize), so real batches/sub-calls never
    // land here; waiting is still the safe answer if one does.
    const last = inWindow[inWindow.length - 1];
    return last ? Math.max(0, last.at + windowMs - now) : windowMs;
  }

  /**
   * May enrichment spend `units` right now? Computes every pause
   * (user-quiet, hourly budget, daily budget) and reports the
   * LONGEST wait with its reason: enrichment cannot spend until
   * all of them have elapsed, so reporting the first/shortest
   * would understate the pause (and Settings' paused-until).
   * Ties keep the earlier reason in quiet -> hourly -> daily
   * order; the wait is the same either way. Does not record
   * spend; call `reserve` to check-and-record atomically.
   */
  check(units: number, now: number): EnrichmentAllowance {
    this.prune(now);
    const candidates: { waitMs: number; reason: EnrichmentPauseReason }[] = [
      { waitMs: Math.max(0, this.userQuietUntil - now), reason: "user-quiet" },
      {
        waitMs: this.budgetWaitMs(
          now,
          HOUR_MS,
          this.config.hourlyBudget,
          units,
        ),
        reason: "hourly-budget",
      },
      {
        waitMs: this.budgetWaitMs(now, DAY_MS, this.config.dailyBudget, units),
        reason: "daily-budget",
      },
    ];
    const longest = candidates.reduce((best, candidate) =>
      candidate.waitMs > best.waitMs ? candidate : best,
    );
    if (longest.waitMs > 0) {
      return { allowed: false, waitMs: longest.waitMs, reason: longest.reason };
    }
    return { allowed: true, waitMs: 0 };
  }

  /**
   * Check and, if allowed, record the spend. Reserve BEFORE the
   * Spotify call: a call that then 429s or gate-blocks has still been
   * counted, which errs on the side of spending less quota.
   */
  reserve(units: number, now: number): EnrichmentAllowance {
    const allowance = this.check(units, now);
    if (allowance.allowed) {
      this.spend.push({ at: now, units });
    }
    return allowance;
  }

  /** Units spent in the last hour / day (for status + logs). */
  usage(now: number): { hourly: number; daily: number } {
    this.prune(now);
    return {
      hourly: this.windowUsage(now, HOUR_MS),
      daily: this.windowUsage(now, DAY_MS),
    };
  }
}

/** Process-wide pacer shared by the worker and the user-action routes. */
export const enrichmentPacer = new EnrichmentPacer(enrichmentPacingConfig);

/**
 * Stamp a discrete user action (playlist write, manual refresh,
 * genuine login, play) so enrichment yields around it. Polling
 * callers must not stamp: now-playing polls every ~15s while its
 * page is open, so stamping would pause enrichment indefinitely —
 * its "high" queue tier already puts it ahead of enrichment.
 */
export const noteUserSpotifyAction = () => {
  enrichmentPacer.noteUserAction(Date.now());
};
