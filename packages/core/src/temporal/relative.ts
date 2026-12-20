import { DAY_MS, HOUR_MS, MINUTE_MS } from "./constants.js";
import type { PublicationWindow } from "./schema.js";
import {
  calendarDayBounds,
  parseTimeZoneOffsetMinutes,
  type RelativeTemporalOptions,
} from "./timezone.js";

const INSTANT_PHRASE =
  /^(?:just\s+posted|just\s+now|moments?\s+ago|<\s*1\s*(?:hour|hr)\s+ago|(?:less\s+than|under)\s+(?:an?|1)\s*(?:hour|hr)\s+ago|刚刚|刚才|1小时内)$/i;

function unknownWindow(originalText: string | undefined): PublicationWindow {
  return {
    precision: "unknown",
    earliest: null,
    latest: null,
    ...(originalText ? { originalText } : {}),
  };
}

function relativeWindow(
  earliestMs: number,
  latestMs: number,
  originalText: string | undefined,
): PublicationWindow {
  return {
    precision: "relative",
    earliest: new Date(earliestMs).toISOString(),
    latest: new Date(latestMs).toISOString(),
    originalText,
  };
}

function approximateOlderThan(
  referenceMs: number,
  count: number,
  unitMs: number,
  originalText: string | undefined,
): PublicationWindow {
  return {
    precision: "approximate",
    earliest: null,
    latest: new Date(referenceMs - count * unitMs).toISOString(),
    originalText,
  };
}

function rollingWindow(
  referenceMs: number,
  count: number,
  unitMs: number,
  originalText: string | undefined,
): PublicationWindow {
  return {
    precision: "relative",
    earliest: new Date(referenceMs - (count + 1) * unitMs).toISOString(),
    latest: new Date(referenceMs - count * unitMs).toISOString(),
    originalText,
  };
}

function validCount(count: number): boolean {
  return Number.isSafeInteger(count) && count > 0 && count <= 3650;
}

function englishUnitMs(unit: string): number {
  if (unit.startsWith("min")) return MINUTE_MS;
  if (unit.startsWith("h")) return HOUR_MS;
  if (unit.startsWith("d")) return DAY_MS;
  if (unit.startsWith("w")) return 7 * DAY_MS;
  return 30 * DAY_MS;
}

function englishOlderUnitMs(unit: string): number {
  if (unit.startsWith("week")) return 7 * DAY_MS;
  if (unit.startsWith("month")) return 30 * DAY_MS;
  return DAY_MS;
}

function chineseUnitMs(unit: string): number {
  if (unit === "分钟") return MINUTE_MS;
  if (unit === "小时") return HOUR_MS;
  if (unit === "天") return DAY_MS;
  if (unit === "周") return 7 * DAY_MS;
  return 30 * DAY_MS;
}

function matchInstant(
  lower: string,
  referenceMs: number,
  originalText: string | undefined,
): PublicationWindow | null {
  if (!INSTANT_PHRASE.test(lower)) return null;
  return relativeWindow(referenceMs - HOUR_MS, referenceMs, originalText);
}

function matchCalendarDay(
  lower: string,
  referenceMs: number,
  timeZoneOffset: number | string | undefined,
  originalText: string | undefined,
): PublicationWindow | null {
  const tzMinutes = parseTimeZoneOffsetMinutes(timeZoneOffset);
  if (/^(?:today|今天)$/i.test(lower)) {
    if (tzMinutes !== null) {
      const { earliestMs, latestMs } = calendarDayBounds(
        referenceMs,
        tzMinutes,
        0,
      );
      return relativeWindow(earliestMs, latestMs, originalText);
    }
    return {
      precision: "approximate",
      earliest: new Date(referenceMs - DAY_MS).toISOString(),
      latest: new Date(referenceMs).toISOString(),
      originalText,
    };
  }
  if (!/^(?:yesterday|昨天)$/i.test(lower)) return null;
  if (tzMinutes !== null) {
    const { earliestMs, latestMs } = calendarDayBounds(
      referenceMs,
      tzMinutes,
      1,
    );
    return relativeWindow(earliestMs, latestMs, originalText);
  }
  // Across Earth timezones [-12:00..+14:00], "yesterday" can end right before
  // referenceMs or start up to 48h earlier; avoid false rolling [ref-48h, ref-24h].
  return {
    precision: "approximate",
    earliest: new Date(referenceMs - 2 * DAY_MS).toISOString(),
    latest: new Date(referenceMs).toISOString(),
    originalText,
  };
}

function matchOpenEnded(
  cleaned: string,
  lower: string,
  referenceMs: number,
  originalText: string | undefined,
  unknown: PublicationWindow,
): PublicationWindow | null {
  const plusMatch =
    /^(?:(?:over|more\s+than)\s+)?(\d+)\+\s*(day|days|week|weeks|month|months)\s+ago$/i.exec(
      lower,
    ) ??
    /^(?:over|more\s+than)\s+(\d+)\s*(day|days|week|weeks|month|months)\s+ago$/i.exec(
      lower,
    );
  if (plusMatch) {
    const count = Number(plusMatch[1]);
    if (!validCount(count)) return unknown;
    return approximateOlderThan(
      referenceMs,
      count,
      englishOlderUnitMs(plusMatch[2]!),
      originalText,
    );
  }

  const zhPlusMatch = /^(?:超过)?(\d+)\+?\s*(天|周|个月)(?:前|以上)$/.exec(
    cleaned,
  );
  if (
    !zhPlusMatch ||
    !(
      cleaned.includes("+") ||
      cleaned.startsWith("超过") ||
      cleaned.endsWith("以上")
    )
  ) {
    return null;
  }
  const count = Number(zhPlusMatch[1]);
  if (!validCount(count)) return unknown;
  return approximateOlderThan(
    referenceMs,
    count,
    chineseUnitMs(zhPlusMatch[2]!),
    originalText,
  );
}

function matchRolling(
  cleaned: string,
  lower: string,
  referenceMs: number,
  originalText: string | undefined,
  unknown: PublicationWindow,
): PublicationWindow | null {
  const enMatch =
    /^(a|an|\d+)\s*(minute|minutes|min|mins|hour|hours|hr|hrs|day|days|week|weeks|month|months)\s+ago$/i.exec(
      lower,
    );
  if (enMatch) {
    const count =
      enMatch[1] === "a" || enMatch[1] === "an" ? 1 : Number(enMatch[1]);
    if (!validCount(count)) return unknown;
    return rollingWindow(
      referenceMs,
      count,
      englishUnitMs(enMatch[2]!),
      originalText,
    );
  }

  const zhMatch = /^(\d+)\s*(分钟|小时|天|周|个月)前$/.exec(cleaned);
  if (!zhMatch) return null;
  const count = Number(zhMatch[1]);
  if (!validCount(count)) return unknown;
  return rollingWindow(
    referenceMs,
    count,
    chineseUnitMs(zhMatch[2]!),
    originalText,
  );
}

/**
 * Parse well-understood relative publication phrases against the search
 * execution's fixed reference timestamp.
 * - Calendar-day phrases ("today", "yesterday", "今天", "昨天") use reliable
 *   source timezone offsets when available, and conservative timezone-spanning
 *   envelopes when the source timezone is unknown.
 * - Rolling-duration phrases ("just posted", "14 hours ago", "2 days ago",
 *   "30+ days ago", "刚刚", "2天前") derive bounded intervals relative to `referenceMs`.
 * - Ambiguous or unsupported strings remain `"unknown"` while preserving `originalText`.
 */
export function deriveRelativeTemporalWindow(
  phrase: string,
  referenceMs: number,
  options?: RelativeTemporalOptions,
): PublicationWindow {
  const cleanedRaw = phrase.normalize("NFKC").trim().replace(/\s+/g, " ");
  const originalText = cleanedRaw ? cleanedRaw.slice(0, 128) : undefined;
  const cleaned = cleanedRaw
    .replace(/^(?:posted|published|listed)\s+(?:about\s+|approx\.?\s+)?/i, "")
    .replace(/^(?:发布于|发布时间[:：]?)\s*/, "")
    .trim();
  const lower = cleaned.toLowerCase();
  const unknown = unknownWindow(originalText);
  if (!cleaned || !Number.isFinite(referenceMs)) return unknown;

  return (
    matchInstant(lower, referenceMs, originalText) ??
    matchCalendarDay(
      lower,
      referenceMs,
      options?.timeZoneOffset,
      originalText,
    ) ??
    matchOpenEnded(cleaned, lower, referenceMs, originalText, unknown) ??
    matchRolling(cleaned, lower, referenceMs, originalText, unknown) ??
    unknown
  );
}
