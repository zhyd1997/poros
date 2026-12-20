import {
  DAY_MS,
  HOUR_MS,
  MINUTE_MS,
  calendarDayBounds,
  parseTimeZoneOffsetMinutes,
  type PublicationWindow,
  type RelativeTemporalOptions,
} from "./calendar.js";

const NEAR_INSTANT =
  /^(?:just\s+posted|just\s+now|moments?\s+ago|<\s*1\s*(?:hour|hr)\s+ago|(?:less\s+than|under)\s+(?:an?|1)\s*(?:hour|hr)\s+ago|刚刚|刚才|1小时内)$/i;
const TODAY_PATTERN = /^(?:today|今天)$/i;
const YESTERDAY_PATTERN = /^(?:yesterday|昨天)$/i;
const EN_PLUS_1 =
  /^(?:(?:over|more\s+than)\s+)?(\d+)\+\s*(day|days|week|weeks|month|months)\s+ago$/i;
const EN_PLUS_2 =
  /^(?:over|more\s+than)\s+(\d+)\s*(day|days|week|weeks|month|months)\s+ago$/i;
const ZH_PLUS = /^(?:超过)?(\d+)\+?\s*(天|周|个月)(?:前|以上)$/;
const EN_ROLLING =
  /^(a|an|\d+)\s*(minute|minutes|min|mins|hour|hours|hr|hrs|day|days|week|weeks|month|months)\s+ago$/i;
const ZH_ROLLING = /^(\d+)\s*(分钟|小时|天|周|个月)前$/;

function enUnitMs(unit: string): number {
  if (unit.startsWith("min")) return MINUTE_MS;
  if (unit.startsWith("h")) return HOUR_MS;
  if (unit.startsWith("d")) return DAY_MS;
  if (unit.startsWith("w")) return 7 * DAY_MS;
  return 30 * DAY_MS;
}

const ZH_UNIT_MS: Readonly<Record<string, number>> = {
  分钟: MINUTE_MS,
  小时: HOUR_MS,
  天: DAY_MS,
  周: 7 * DAY_MS,
  个月: 30 * DAY_MS,
};

function isValidCount(count: number): boolean {
  return Number.isSafeInteger(count) && count > 0 && count <= 3650;
}

function calendarDayWindow(
  referenceMs: number,
  tzMinutes: number | null,
  daysBack: 0 | 1,
  originalText?: string,
): PublicationWindow {
  if (tzMinutes !== null) {
    const { earliestMs, latestMs } = calendarDayBounds(
      referenceMs,
      tzMinutes,
      daysBack,
    );
    return {
      precision: "relative",
      earliest: new Date(earliestMs).toISOString(),
      latest: new Date(latestMs).toISOString(),
      originalText,
    };
  }
  const spanDays = daysBack === 0 ? 1 : 2;
  return {
    precision: "approximate",
    earliest: new Date(referenceMs - spanDays * DAY_MS).toISOString(),
    latest: new Date(referenceMs).toISOString(),
    originalText,
  };
}

function olderThanWindow(
  count: number,
  unitMs: number,
  referenceMs: number,
  originalText?: string,
): PublicationWindow | null {
  if (!isValidCount(count)) return null;
  return {
    precision: "approximate",
    earliest: null,
    latest: new Date(referenceMs - count * unitMs).toISOString(),
    originalText,
  };
}

function rollingWindow(
  count: number,
  unitMs: number,
  referenceMs: number,
  originalText?: string,
): PublicationWindow | null {
  if (!isValidCount(count)) return null;
  return {
    precision: "relative",
    earliest: new Date(referenceMs - (count + 1) * unitMs).toISOString(),
    latest: new Date(referenceMs - count * unitMs).toISOString(),
    originalText,
  };
}

function matchOlderPhrase(
  cleaned: string,
  lower: string,
  referenceMs: number,
  originalText?: string,
): PublicationWindow | null {
  const plusMatch = EN_PLUS_1.exec(lower) ?? EN_PLUS_2.exec(lower);
  if (plusMatch) {
    return olderThanWindow(
      Number(plusMatch[1]),
      enUnitMs(plusMatch[2]!),
      referenceMs,
      originalText,
    );
  }
  const zhPlus = ZH_PLUS.exec(cleaned);
  const isOpenEndedZh =
    cleaned.includes("+") ||
    cleaned.startsWith("超过") ||
    cleaned.endsWith("以上");
  if (zhPlus && isOpenEndedZh) {
    return olderThanWindow(
      Number(zhPlus[1]),
      ZH_UNIT_MS[zhPlus[2]!] ?? DAY_MS,
      referenceMs,
      originalText,
    );
  }
  return null;
}

function matchRollingPhrase(
  cleaned: string,
  lower: string,
  referenceMs: number,
  originalText?: string,
): PublicationWindow | null {
  const enMatch = EN_ROLLING.exec(lower);
  if (enMatch) {
    const count =
      enMatch[1] === "a" || enMatch[1] === "an" ? 1 : Number(enMatch[1]);
    return rollingWindow(
      count,
      enUnitMs(enMatch[2]!),
      referenceMs,
      originalText,
    );
  }
  const zhMatch = ZH_ROLLING.exec(cleaned);
  if (zhMatch) {
    return rollingWindow(
      Number(zhMatch[1]),
      ZH_UNIT_MS[zhMatch[2]!] ?? DAY_MS,
      referenceMs,
      originalText,
    );
  }
  return null;
}

/**
 * Parse well-understood relative publication phrases against a fixed reference timestamp.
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
  const unknown: PublicationWindow = {
    precision: "unknown",
    earliest: null,
    latest: null,
    ...(originalText ? { originalText } : {}),
  };
  if (!cleaned || !Number.isFinite(referenceMs)) return unknown;

  if (NEAR_INSTANT.test(lower)) {
    return {
      precision: "relative",
      earliest: new Date(referenceMs - HOUR_MS).toISOString(),
      latest: new Date(referenceMs).toISOString(),
      originalText,
    };
  }
  const tzMinutes = parseTimeZoneOffsetMinutes(options?.timeZoneOffset);
  if (TODAY_PATTERN.test(lower)) {
    return calendarDayWindow(referenceMs, tzMinutes, 0, originalText);
  }
  if (YESTERDAY_PATTERN.test(lower)) {
    return calendarDayWindow(referenceMs, tzMinutes, 1, originalText);
  }
  return (
    matchOlderPhrase(cleaned, lower, referenceMs, originalText) ??
    matchRollingPhrase(cleaned, lower, referenceMs, originalText) ??
    unknown
  );
}
