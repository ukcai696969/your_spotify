/**
 * Standalone fixture for enrichment pacing/priority (no test infra in
 * this repo). Run from apps/server:
 *   ./node_modules/.bin/ts-node --transpile-only \
 *     -O '{"module":"commonjs","moduleResolution":"node","rootDir":".","ignoreDeprecations":"6.0"}' \
 *     scripts/enrichment-pacing.fixture.ts
 * (Missing-env warnings on stderr are expected; no secrets needed.)
 * Exits non-zero on the first failed assertion.
 */
import assert from "node:assert";

import {
  effectiveEnrichmentBatchSize,
  EnrichmentPacer,
  resolveEnrichmentPause,
} from "../src/spotify/enrichmentPacing";

const config = {
  batchSize: 5,
  intervalMs: 240_000,
  hourlyBudget: 90,
  dailyBudget: 1200,
  userQuietMs: 120_000,
};
const t0 = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;

// Defaults-shaped drain: 5 ids every 4min for an hour = 75 units,
// under the 90/hour budget, so pacing alone never trips the cap.
{
  const pacer = new EnrichmentPacer(config);
  for (let i = 0; i < 15; i += 1) {
    const allowance = pacer.reserve(5, t0 + i * 4 * MIN);
    assert.equal(allowance.allowed, true, `batch ${i} should be allowed`);
  }
  assert.equal(pacer.usage(t0 + 59 * MIN).hourly, 75);
}

// Hourly budget: the 19th 5-id batch inside one hour (95 > 90) is
// refused with a wait until the oldest spend expires.
{
  const pacer = new EnrichmentPacer(config);
  for (let i = 0; i < 18; i += 1) {
    assert.equal(pacer.reserve(5, t0 + i * MIN).allowed, true);
  }
  const refused = pacer.reserve(5, t0 + 18 * MIN);
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, "hourly-budget");
  assert.equal(refused.waitMs, HOUR - 18 * MIN);
  // Refused reservations record no spend.
  assert.equal(pacer.usage(t0 + 18 * MIN).hourly, 90);
  // After the oldest batch expires, spending resumes.
  assert.equal(pacer.reserve(5, t0 + HOUR + 1).allowed, true);
}

// Daily budget binds even when every hour is under the hourly cap.
{
  const pacer = new EnrichmentPacer({ ...config, dailyBudget: 100 });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(pacer.reserve(5, t0 + i * HOUR).allowed, true);
  }
  const refused = pacer.reserve(5, t0 + 20 * HOUR);
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, "daily-budget");
  assert.ok(refused.waitMs > 0 && refused.waitMs <= 24 * HOUR);
}

// User priority: a discrete click pauses enrichment for the quiet
// period and repeated clicks extend it. Polling/now-playing never
// stamps (no such caller remains), so an open now-playing page
// cannot pause enrichment indefinitely.
{
  const pacer = new EnrichmentPacer(config);
  pacer.noteUserAction(t0);
  const during = pacer.check(5, t0 + 60_000);
  assert.equal(during.allowed, false);
  assert.equal(during.reason, "user-quiet");
  assert.equal(during.waitMs, 60_000);
  pacer.noteUserAction(t0 + 100_000); // another click extends
  assert.equal(pacer.quietUntil(), t0 + 220_000);
  assert.equal(pacer.check(5, t0 + 220_000).allowed, true);
}

// Combined pauses: check() reports the LONGEST wait with its
// reason, not the first pause it finds — enrichment cannot spend
// until every pause has elapsed.
{
  // Quiet + hourly budget, budget longer: 2min quiet vs 59min
  // until the hourly spend expires -> hourly-budget wins.
  const broke = new EnrichmentPacer({ ...config, hourlyBudget: 5 });
  assert.equal(broke.reserve(5, t0).allowed, true);
  broke.noteUserAction(t0 + MIN);
  const budgetLonger = broke.check(5, t0 + MIN);
  assert.equal(budgetLonger.allowed, false);
  assert.equal(budgetLonger.reason, "hourly-budget");
  assert.equal(budgetLonger.waitMs, HOUR - MIN);

  // Quiet + hourly budget, quiet longer: click at +59min gives a
  // 2min quiet vs 1min until the hourly spend expires ->
  // user-quiet wins.
  const quietLongerPacer = new EnrichmentPacer({ ...config, hourlyBudget: 5 });
  assert.equal(quietLongerPacer.reserve(5, t0).allowed, true);
  quietLongerPacer.noteUserAction(t0 + 59 * MIN);
  const quietLonger = quietLongerPacer.check(5, t0 + 59 * MIN);
  assert.equal(quietLonger.allowed, false);
  assert.equal(quietLonger.reason, "user-quiet");
  assert.equal(quietLonger.waitMs, 2 * MIN);

  // Hourly + daily budget, daily longer: spends at t0 and t0+1h
  // exhaust both windows; hourly frees in 1h, daily not for 23h
  // -> daily-budget wins.
  const dailyLongerPacer = new EnrichmentPacer({
    ...config,
    hourlyBudget: 5,
    dailyBudget: 10,
  });
  assert.equal(dailyLongerPacer.reserve(5, t0).allowed, true);
  assert.equal(dailyLongerPacer.reserve(5, t0 + HOUR).allowed, true);
  const dailyLonger = dailyLongerPacer.check(5, t0 + HOUR);
  assert.equal(dailyLonger.allowed, false);
  assert.equal(dailyLonger.reason, "daily-budget");
  assert.equal(dailyLonger.waitMs, 23 * HOUR);

  // Hourly + daily budget, hourly longer: spends at t0 and
  // t0+23.5h exhaust both windows; daily frees in 30min (oldest
  // spend expires), hourly not for 1h -> hourly-budget wins.
  const hourlyLongerPacer = new EnrichmentPacer({
    ...config,
    hourlyBudget: 5,
    dailyBudget: 10,
  });
  assert.equal(hourlyLongerPacer.reserve(5, t0).allowed, true);
  assert.equal(
    hourlyLongerPacer.reserve(5, t0 + 23 * HOUR + 30 * MIN).allowed,
    true,
  );
  const hourlyLonger = hourlyLongerPacer.check(5, t0 + 23 * HOUR + 30 * MIN);
  assert.equal(hourlyLonger.allowed, false);
  assert.equal(hourlyLonger.reason, "hourly-budget");
  assert.equal(hourlyLonger.waitMs, HOUR);
}

// Bisect/fallback-sized reservations count every unit attempted.
{
  const pacer = new EnrichmentPacer({ ...config, hourlyBudget: 20 });
  assert.equal(pacer.reserve(5, t0).allowed, true); // batch
  assert.equal(pacer.reserve(3, t0).allowed, true); // bisect half
  assert.equal(pacer.reserve(2, t0).allowed, true); // bisect half
  assert.equal(pacer.reserve(1, t0).allowed, true); // single fallback
  assert.equal(pacer.usage(t0).hourly, 11);
}

// A budget below the configured batch size clamps the effective
// batch instead of wedging enrichment in a permanent pause, and a
// clamped batch then fits the budget window.
{
  assert.equal(effectiveEnrichmentBatchSize(5, 90, 1200), 5);
  assert.equal(effectiveEnrichmentBatchSize(5, 3, 1200), 3);
  assert.equal(effectiveEnrichmentBatchSize(5, 90, 2), 2);
  const clamped = effectiveEnrichmentBatchSize(5, 3, 1200);
  const pacer = new EnrichmentPacer({ ...config, hourlyBudget: 3 });
  assert.equal(pacer.reserve(clamped, t0).allowed, true);
  assert.equal(pacer.reserve(clamped, t0 + HOUR + 1).allowed, true);
}

// Settings pause reporting: the longest of gate vs pacing
// allowance wins, with its reason; neither active means no pause.
{
  const quiet = {
    allowed: false,
    waitMs: 10 * MIN,
    reason: "user-quiet" as const,
  };
  // Longer quiet/budget pause beats a shorter gate.
  assert.deepEqual(resolveEnrichmentPause(t0 + 2 * MIN, quiet, t0), {
    pausedUntilMs: t0 + 10 * MIN,
    pauseReason: "user-quiet",
  });
  // Longer gate beats a shorter allowance pause.
  assert.deepEqual(resolveEnrichmentPause(t0 + 30 * MIN, quiet, t0), {
    pausedUntilMs: t0 + 30 * MIN,
    pauseReason: "rate-limit-gate",
  });
  // Gate alone, allowance alone, and neither.
  assert.deepEqual(
    resolveEnrichmentPause(t0 + 5 * MIN, { allowed: true, waitMs: 0 }, t0),
    { pausedUntilMs: t0 + 5 * MIN, pauseReason: "rate-limit-gate" },
  );
  assert.deepEqual(resolveEnrichmentPause(0, quiet, t0), {
    pausedUntilMs: t0 + 10 * MIN,
    pauseReason: "user-quiet",
  });
  assert.deepEqual(
    resolveEnrichmentPause(0, { allowed: true, waitMs: 0 }, t0),
    { pausedUntilMs: null, pauseReason: null },
  );
}

console.log("enrichment-pacing fixture: all assertions passed");
