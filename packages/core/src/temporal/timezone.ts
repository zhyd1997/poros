import { MINUTE_MS, DAY_MS } from "./constants.js";

export interface RelativeTemporalOptions {
  /**
   * Reliable source timezone offset from UTC: either minutes in [-720, +840]
   * (e.g. 480 for UTC+8, -240 for UTC-4, 0 for UTC) or an offset string such
   * as "Z", "+08:00", "-04:00", "UTC+8", or "UTC-05:00".
   * Omit when the source timezone is unknown so calendar-day phrases stay
   * conservative across Earth timezones instead of inventing false precision.
   */
  timeZoneOffset?: number | string;
}

const MIN_TZ_OFFSET_MINUTES = -12 * 60;
const MAX_TZ_OFFSET_MINUTES = 14 * 60;

export function parseTimeZoneOffsetMinutes(
  raw: number | string | null | undefined,
): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") {
    if (
      !Number.isSafeInteger(raw) ||
      raw < MIN_TZ_OFFSET_MINUTES ||
      raw > MAX_TZ_OFFSET_MINUTES
    ) {
      return null;
    }
    return raw;
  }
  const cleaned = raw.trim().toUpperCase();
  if (cleaned === "Z" || cleaned === "UTC" || cleaned === "GMT") return 0;
  const match = /^(?:(?:UTC|GMT)\s*)?([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(
    cleaned,
  );
  if (!match) return null;
  const sign = match[1] === "-" ? -1 : 1;
  const hours = Number(match[2]);
  const minutes = match[3] ? Number(match[3]) : 0;
  if (minutes >= 60) return null;
  const total = sign * (hours * 60 + minutes);
  if (total < MIN_TZ_OFFSET_MINUTES || total > MAX_TZ_OFFSET_MINUTES) {
    return null;
  }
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
  const earliestMs = localMidnightMs - daysBack * DAY_MS;
  const latestMs =
    daysBack === 0
      ? referenceMs
      : localMidnightMs - (daysBack - 1) * DAY_MS - 1;
  return { earliestMs, latestMs };
}
