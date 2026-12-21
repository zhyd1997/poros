import { z } from "zod";
import { text, timestamp } from "../request.js";

export const temporalPrecisionSchema = z.enum([
  "exact",
  "date-only",
  "relative",
  "approximate",
  "unknown",
]);
export type TemporalPrecision = z.infer<typeof temporalPrecisionSchema>;

export const publicationWindowSchema = z
  .strictObject({
    precision: temporalPrecisionSchema,
    earliest: timestamp.nullable(),
    latest: timestamp.nullable(),
    originalText: text.max(128).optional(),
  })
  .refine(
    ({ earliest, latest }) =>
      !earliest || !latest || Date.parse(earliest) <= Date.parse(latest),
    "Temporal window must be ordered",
  );
export type PublicationWindow = z.infer<typeof publicationWindowSchema>;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

export function isValidCalendarDate(
  year: number,
  month: number,
  day: number,
): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

export function isValidIsoCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(raw.trim());
  if (!match) return false;
  return isValidCalendarDate(
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
  );
}

export function createExactPublicationWindow(
  iso: string,
  originalText?: string,
): PublicationWindow {
  return {
    precision: "exact",
    earliest: iso,
    latest: iso,
    ...(originalText ? { originalText } : {}),
  };
}

export function createDateOnlyPublicationWindow(
  dateOnly: string,
): PublicationWindow | null {
  const trimmed = dateOnly.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  if (
    !isValidCalendarDate(Number(match[1]), Number(match[2]), Number(match[3]))
  ) {
    return null;
  }
  const earliest = `${trimmed}T00:00:00Z`;
  const latest = `${trimmed}T23:59:59.999Z`;
  if (!Number.isFinite(Date.parse(earliest))) return null;
  return { precision: "date-only", earliest, latest, originalText: trimmed };
}

export interface RelativeTemporalOptions {
  timeZoneOffset?: number | string;
}

const MIN_TZ_OFFSET_MINUTES = -12 * 60;
const MAX_TZ_OFFSET_MINUTES = 14 * 60;
const TZ_OFFSET_PATTERN = /^(?:(?:UTC|GMT)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/;

function inTzRange(minutes: number): boolean {
  return minutes >= MIN_TZ_OFFSET_MINUTES && minutes <= MAX_TZ_OFFSET_MINUTES;
}

export function parseTimeZoneOffsetMinutes(
  raw: number | string | null | undefined,
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && inTzRange(raw) ? raw : null;
  }
  const cleaned = raw.trim().toUpperCase();
  if (cleaned === "Z" || cleaned === "UTC" || cleaned === "GMT") return 0;
  const match = TZ_OFFSET_PATTERN.exec(cleaned);
  if (!match) return null;
  const minutes = match[3] ? Number(match[3]) : 0;
  if (minutes >= 60) return null;
  const total = (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + minutes);
  if (!inTzRange(total)) return null;
  return total === 0 ? 0 : total;
}

export function calendarDayBounds(
  referenceMs: number,
  offsetMinutes: number,
  daysBack: number,
): { earliestMs: number; latestMs: number } {
  const offsetMs = offsetMinutes * MINUTE_MS;
  const localMidnightMs =
    Math.floor((referenceMs + offsetMs) / DAY_MS) * DAY_MS - offsetMs;
  return {
    earliestMs: localMidnightMs - daysBack * DAY_MS,
    latestMs:
      daysBack === 0
        ? referenceMs
        : localMidnightMs - (daysBack - 1) * DAY_MS - 1,
  };
}
