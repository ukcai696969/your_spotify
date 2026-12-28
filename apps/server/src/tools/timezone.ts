import { User } from "../database/schemas/user";
import { getWithDefault } from "./env";

/**
 * Timezone resolution for fork features, matching the convention already
 * used by the stats aggregations (statsTools.getGroupByDateProjection):
 * the user's own settings timezone wins, then the TIMEZONE env var, then
 * Europe/Paris. Set TIMEZONE=Europe/London (or the timezone in the app
 * settings) for UK local days/hours.
 */
export function resolveTimezone(user?: Pick<User, "settings"> | null): string {
  return user?.settings?.timezone ?? getWithDefault("TIMEZONE", "Europe/Paris");
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  /** 0 = Sunday ... 6 = Saturday, same convention as Date.getDay(). */
  weekday: number;
}

const WEEKDAYS: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export function getZonedParts(date: Date, timezone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  }).formatToParts(date);
  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    // hourCycle h23 can still report "24" at midnight in some ICU versions.
    hour: Number(get("hour")) % 24,
    minute: Number(get("minute")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

const pad2 = (value: number) => value.toString().padStart(2, "0");

/** Calendar date (YYYY-MM-DD) of an instant in the given timezone. */
export function dateStringInTimezone(date: Date, timezone: string): string {
  const { year, month, day } = getZonedParts(date, timezone);
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Add days to a YYYY-MM-DD calendar date. Done in UTC purely as calendar
 * arithmetic, so DST never shifts the result.
 */
export function addDaysToDateString(dateString: string, days: number): string {
  const [year, month, day] = dateString.split("-").map(Number);
  const date = new Date(Date.UTC(year!, month! - 1, day! + days));
  return [
    date.getUTCFullYear(),
    pad2(date.getUTCMonth() + 1),
    pad2(date.getUTCDate()),
  ].join("-");
}

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD). */
export function diffDateStrings(from: string, to: string): number {
  const parse = (value: string) => {
    const [year, month, day] = value.split("-").map(Number);
    return Date.UTC(year!, month! - 1, day!);
  };
  return Math.round((parse(to) - parse(from)) / (24 * 60 * 60 * 1000));
}
