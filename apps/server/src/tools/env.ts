import { z } from "zod";

import { toBoolean, toNumber } from "./zod";

const validators = {
  CLIENT_ENDPOINT: z.string(),
  MAX_IMPORT_CACHE_SIZE: z.preprocess(toNumber, z.number().optional()),
  CORS: z.string().optional(),
  MONGO_ENDPOINT: z.string().optional(),
  SPOTIFY_PUBLIC: z.string(),
  SPOTIFY_SECRET: z.string(),
  API_ENDPOINT: z.string(),
  PORT: z.preprocess(toNumber, z.number().optional()),
  TIMEZONE: z.string().optional(),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).optional(),
  NODE_ENV: z.enum(["production", "development"]).optional(),
  OFFLINE_DEV_ID: z.string().optional(),
  COOKIE_VALIDITY_MS: z.string().optional(),
  MONGO_NO_ADMIN_RIGHTS: z.preprocess(toBoolean, z.boolean().optional()),
  PROMETHEUS_USERNAME: z.string().optional(),
  PROMETHEUS_PASSWORD: z.string().optional(),
  // Discord weekly recap (fork feature). Unset webhook = recap disabled.
  DISCORD_WEBHOOK_URL: z.string().url().optional(),
  // 0 = Sunday ... 6 = Saturday, in the recap user's timezone
  // (user settings timezone, else TIMEZONE, else Europe/Paris).
  DISCORD_RECAP_DAY: z.preprocess(
    toNumber,
    z.number().int().min(0).max(6).optional(),
  ),
  DISCORD_RECAP_HOUR: z.preprocess(
    toNumber,
    z.number().int().min(0).max(23).optional(),
  ),
  DISCORD_RECAP_MINUTE: z.preprocess(
    toNumber,
    z.number().int().min(0).max(59).optional(),
  ),
  // Public now-playing endpoint (fork feature). Off unless explicitly true;
  // a valid per-user public token (?token=...) also unlocks it for that user.
  NOW_PLAYING_PUBLIC: z.preprocess(toBoolean, z.boolean().optional()),
  // How often to poll Spotify recently-played, in seconds (fork feature).
  // Default 60. Minimum 30 to stay well inside Spotify rate limits.
  POLL_INTERVAL_SECONDS: z.preprocess(
    toNumber,
    z.number().int().min(30).max(3600).optional(),
  ),
  // Deferred enrichment pacing (fork feature). A batch call costs
  // roughly one Spotify quota unit per id in development mode, so
  // enrichment runs tiny and slow and yields to user actions; see
  // spotify/enrichmentPacing.ts. Defaults: 5 ids every 240s, at most
  // 90 units/hour and 1200 units/day, pausing for 120s after a
  // discrete user action (playlist write, manual refresh, validated
  // login, play; not polling/now-playing). The effective batch size
  // is clamped to the smaller budget, so a budget below the batch
  // size cannot pause enrichment permanently.
  ENRICHMENT_BATCH_SIZE: z.preprocess(
    toNumber,
    z.number().int().min(1).max(10).optional(),
  ),
  ENRICHMENT_INTERVAL_SECONDS: z.preprocess(
    toNumber,
    z.number().int().min(60).max(3600).optional(),
  ),
  ENRICHMENT_HOURLY_BUDGET: z.preprocess(
    toNumber,
    z.number().int().min(1).max(100000).optional(),
  ),
  ENRICHMENT_DAILY_BUDGET: z.preprocess(
    toNumber,
    z.number().int().min(1).max(1000000).optional(),
  ),
  ENRICHMENT_USER_QUIET_SECONDS: z.preprocess(
    toNumber,
    z.number().int().min(0).max(3600).optional(),
  ),
} as const;

const validatedEnv: Record<string, any> = {};

type EnvVariable = keyof typeof validators;

export function getWithDefault<E extends EnvVariable>(
  variable: E,
  defaultValue: NonNullable<z.infer<(typeof validators)[E]>>,
): NonNullable<z.infer<(typeof validators)[E]>> {
  return validatedEnv[variable] ?? defaultValue;
}

export function get<E extends EnvVariable>(
  variable: E,
): z.infer<(typeof validators)[E]> {
  return validatedEnv[variable];
}

Object.entries(validators).forEach(([key, value]) => {
  const v = process.env[key];
  try {
    const output = value.parse(v);
    validatedEnv[key] = output;
  } catch (e) {
    console.error(`[error] ${key} env variable is missing`);
    if (e instanceof z.ZodError) {
      e.issues.forEach((issue) => {
        console.error(`[error] -> ${issue.message}`);
      });
    }
  }
});

export const logLevel = getWithDefault("LOG_LEVEL", "info");
