import { z } from "zod";
import { text, timestamp } from "./request.js";
import type { FieldState, JobOpportunity } from "./result.js";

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

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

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
  return {
    precision: "date-only",
    earliest,
    latest,
    originalText: trimmed,
  };
}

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

function calendarDayBounds(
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

export const temporalStatusSchema = z.enum([
  "verified-in-window",
  "inferred-in-window",
  "possibly-in-window",
  "verified-outside-window",
  "inferred-outside-window",
  "unknown",
  "conflicting",
]);
export type TemporalStatus = z.infer<typeof temporalStatusSchema>;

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
  const unknown: PublicationWindow = {
    precision: "unknown",
    earliest: null,
    latest: null,
    ...(originalText ? { originalText } : {}),
  };
  if (!cleaned || !Number.isFinite(referenceMs)) return unknown;

  // Rolling near-instant expressions.
  if (
    /^(?:just\s+posted|just\s+now|moments?\s+ago|<\s*1\s*(?:hour|hr)\s+ago|(?:less\s+than|under)\s+(?:an?|1)\s*(?:hour|hr)\s+ago|刚刚|刚才|1小时内)$/i.test(
      lower,
    )
  ) {
    return {
      precision: "relative",
      earliest: new Date(referenceMs - HOUR_MS).toISOString(),
      latest: new Date(referenceMs).toISOString(),
      originalText,
    };
  }

  // Calendar-day expressions: distinguish known source timezone from unknown timezone.
  const tzMinutes = parseTimeZoneOffsetMinutes(options?.timeZoneOffset);
  if (/^(?:today|今天)$/i.test(lower)) {
    if (tzMinutes !== null) {
      const { earliestMs, latestMs } = calendarDayBounds(
        referenceMs,
        tzMinutes,
        0,
      );
      return {
        precision: "relative",
        earliest: new Date(earliestMs).toISOString(),
        latest: new Date(latestMs).toISOString(),
        originalText,
      };
    }
    return {
      precision: "approximate",
      earliest: new Date(referenceMs - DAY_MS).toISOString(),
      latest: new Date(referenceMs).toISOString(),
      originalText,
    };
  }
  if (/^(?:yesterday|昨天)$/i.test(lower)) {
    if (tzMinutes !== null) {
      const { earliestMs, latestMs } = calendarDayBounds(
        referenceMs,
        tzMinutes,
        1,
      );
      return {
        precision: "relative",
        earliest: new Date(earliestMs).toISOString(),
        latest: new Date(latestMs).toISOString(),
        originalText,
      };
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

  // Open-ended older phrases like "30+ days ago", "over 30 days ago", "30+天前", "超过30天前", "30天以上".
  const plusMatch =
    /^(?:(?:over|more\s+than)\s+)?(\d+)\+\s*(day|days|week|weeks|month|months)\s+ago$/i.exec(
      lower,
    ) ??
    /^(?:over|more\s+than)\s+(\d+)\s*(day|days|week|weeks|month|months)\s+ago$/i.exec(
      lower,
    );
  if (plusMatch) {
    const count = Number(plusMatch[1]);
    const unit = plusMatch[2]!;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 3650)
      return unknown;
    const unitMs = unit.startsWith("week")
      ? 7 * DAY_MS
      : unit.startsWith("month")
        ? 30 * DAY_MS
        : DAY_MS;
    return {
      precision: "approximate",
      earliest: null,
      latest: new Date(referenceMs - count * unitMs).toISOString(),
      originalText,
    };
  }

  const zhPlusMatch = /^(?:超过)?(\d+)\+?\s*(天|周|个月)(?:前|以上)$/.exec(
    cleaned,
  );
  if (
    zhPlusMatch &&
    (cleaned.includes("+") ||
      cleaned.startsWith("超过") ||
      cleaned.endsWith("以上"))
  ) {
    const count = Number(zhPlusMatch[1]);
    const unit = zhPlusMatch[2]!;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 3650)
      return unknown;
    const unitMs =
      unit === "天" ? DAY_MS : unit === "周" ? 7 * DAY_MS : 30 * DAY_MS;
    return {
      precision: "approximate",
      earliest: null,
      latest: new Date(referenceMs - count * unitMs).toISOString(),
      originalText,
    };
  }

  // Standard English rolling-duration phrases: "2 days ago", "14 hours ago", "an hour ago", "a week ago".
  const enMatch =
    /^(a|an|\d+)\s*(minute|minutes|min|mins|hour|hours|hr|hrs|day|days|week|weeks|month|months)\s+ago$/i.exec(
      lower,
    );
  if (enMatch) {
    const count =
      enMatch[1] === "a" || enMatch[1] === "an" ? 1 : Number(enMatch[1]);
    const unit = enMatch[2]!;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 3650)
      return unknown;
    const unitMs = unit.startsWith("min")
      ? MINUTE_MS
      : unit.startsWith("h")
        ? HOUR_MS
        : unit.startsWith("d")
          ? DAY_MS
          : unit.startsWith("w")
            ? 7 * DAY_MS
            : 30 * DAY_MS;
    return {
      precision: "relative",
      earliest: new Date(referenceMs - (count + 1) * unitMs).toISOString(),
      latest: new Date(referenceMs - count * unitMs).toISOString(),
      originalText,
    };
  }

  // Standard Chinese rolling-duration phrases: "2天前", "12小时前", "30分钟前", "1周前".
  const zhMatch = /^(\d+)\s*(分钟|小时|天|周|个月)前$/.exec(cleaned);
  if (zhMatch) {
    const count = Number(zhMatch[1]);
    const unit = zhMatch[2]!;
    if (!Number.isSafeInteger(count) || count <= 0 || count > 3650)
      return unknown;
    const unitMs =
      unit === "分钟"
        ? MINUTE_MS
        : unit === "小时"
          ? HOUR_MS
          : unit === "天"
            ? DAY_MS
            : unit === "周"
              ? 7 * DAY_MS
              : 30 * DAY_MS;
    return {
      precision: "relative",
      earliest: new Date(referenceMs - (count + 1) * unitMs).toISOString(),
      latest: new Date(referenceMs - count * unitMs).toISOString(),
      originalText,
    };
  }

  return unknown;
}

function windowBoundsMs(win: PublicationWindow): {
  earliest: number;
  latest: number;
} | null {
  if (win.precision === "unknown") return null;
  if (win.earliest === null && win.latest === null) return null;
  const earliest = win.earliest !== null ? Date.parse(win.earliest) : -Infinity;
  const latest = win.latest !== null ? Date.parse(win.latest) : Infinity;
  if (Number.isNaN(earliest) || Number.isNaN(latest) || earliest > latest) {
    return null;
  }
  return { earliest, latest };
}

function intersectPublicationWindows(
  windows: PublicationWindow[],
): PublicationWindow | null {
  let maxEarliest = -Infinity;
  let minLatest = Infinity;
  let precision: PublicationWindow["precision"] = "approximate";
  const texts: string[] = [];

  for (const win of windows) {
    const bounds = windowBoundsMs(win);
    if (!bounds) return null;
    if (bounds.earliest > maxEarliest) maxEarliest = bounds.earliest;
    if (bounds.latest < minLatest) minLatest = bounds.latest;
    if (win.precision === "exact") precision = "exact";
    else if (win.precision === "date-only" && precision !== "exact")
      precision = "date-only";
    else if (win.precision === "relative" && precision === "approximate")
      precision = "relative";
    if (win.originalText && !texts.includes(win.originalText)) {
      texts.push(win.originalText);
    }
  }
  if (maxEarliest > minLatest) return null;
  const originalText = texts.length
    ? texts.sort().join("; ").slice(0, 128)
    : undefined;
  return {
    precision,
    earliest: Number.isFinite(maxEarliest)
      ? new Date(maxEarliest).toISOString()
      : null,
    latest: Number.isFinite(minLatest)
      ? new Date(minLatest).toISOString()
      : null,
    ...(originalText ? { originalText } : {}),
  };
}

/**
 * Resolve a job's publication temporal window using only publication evidence
 * (never substituting updatedAt, discovered_at, indexed_at, or retrievedAt).
 */
export function resolveJobPublicationWindow(
  job: JobOpportunity,
  referenceMs: number,
  effectivePublishedState: FieldState,
): { window: PublicationWindow; state: FieldState } {
  if (effectivePublishedState === "conflicting") {
    return {
      window: { precision: "unknown", earliest: null, latest: null },
      state: "conflicting",
    };
  }
  if (job.fieldStates?.publishedAt === "unknown") {
    return {
      window: { precision: "unknown", earliest: null, latest: null },
      state: "unknown",
    };
  }
  if (job.publishedWindow && job.publishedWindow.precision !== "unknown") {
    const state =
      job.publishedWindow.precision === "relative" ||
      job.publishedWindow.precision === "approximate"
        ? "inferred"
        : effectivePublishedState === "unknown"
          ? "confirmed"
          : effectivePublishedState;
    return { window: job.publishedWindow, state };
  }
  if (job.publishedAt && effectivePublishedState !== "unknown") {
    const datePart = job.publishedAt.slice(0, 10);
    if (
      isValidIsoCalendarDate(datePart) &&
      Number.isFinite(Date.parse(job.publishedAt))
    ) {
      const hasDateOnlyEvidence = job.sources.some((s) =>
        s.evidence.some(
          (e) => e.field === "publishedAt" && e.excerpt.trim() === datePart,
        ),
      );
      if (hasDateOnlyEvidence && job.publishedAt.endsWith("T00:00:00Z")) {
        const dateWin = createDateOnlyPublicationWindow(datePart);
        if (dateWin) return { window: dateWin, state: effectivePublishedState };
      }
      return {
        window: createExactPublicationWindow(job.publishedAt),
        state: effectivePublishedState,
      };
    }
  }
  // Collect ALL relative publication evidence across sources (reconciling overlaps vs conflicts).
  const derivedWindows: PublicationWindow[] = [];
  for (const source of job.sources) {
    const tzEvidence = source.evidence.find(
      (e) => e.field === "source_timezone",
    )?.excerpt;
    const tzOffset = parseTimeZoneOffsetMinutes(tzEvidence);
    for (const ev of source.evidence) {
      if (ev.field === "relative_posted_at") {
        const derived = deriveRelativeTemporalWindow(
          ev.excerpt,
          referenceMs,
          tzOffset !== null ? { timeZoneOffset: tzOffset } : undefined,
        );
        if (derived.precision !== "unknown") {
          derivedWindows.push(derived);
        }
      }
    }
  }
  if (derivedWindows.length === 1) {
    return { window: derivedWindows[0]!, state: "inferred" };
  }
  if (derivedWindows.length > 1) {
    const intersected = intersectPublicationWindows(derivedWindows);
    if (!intersected) {
      return {
        window: { precision: "unknown", earliest: null, latest: null },
        state: "conflicting",
      };
    }
    return { window: intersected, state: "inferred" };
  }
  return {
    window: { precision: "unknown", earliest: null, latest: null },
    state: "unknown",
  };
}

interface TemporalRecordObservation {
  recordIndex: number;
  state: "confirmed" | "inferred";
  publishedAt: string | null;
  window: PublicationWindow;
  hadExplicitWindow: boolean;
}

export interface ReconciledTemporalResult {
  publishedAt: string | null;
  publishedWindow?: PublicationWindow;
  state: FieldState | null;
  extraEvidence: {
    recordIndex: number;
    field: string;
    excerpt: string;
    status: FieldState;
  }[];
}

function isDateOnlyRecordTimestamp(
  iso: string,
  record: JobOpportunity,
): boolean {
  if (record.publishedWindow?.precision === "date-only") return true;
  if (record.publishedWindow?.precision === "exact") return false;
  if (!/T00:00:00(?:\.000)?Z$/.test(iso)) return false;
  const datePart = iso.slice(0, 10);
  return (
    record.sources.some((s) =>
      s.evidence.some(
        (e) => e.field === "publishedAt" && e.excerpt.trim() === datePart,
      ),
    ) || iso.endsWith("T00:00:00Z")
  );
}

function extractRecordTemporalObservation(
  record: JobOpportunity,
  recordIndex: number,
  referenceMs?: number,
): { obs?: TemporalRecordObservation; conflicting: boolean } {
  const explicit = record.fieldStates?.publishedAt;
  if (explicit === "conflicting") return { conflicting: true };
  if (explicit === "unknown") return { conflicting: false };

  const hasWindow =
    record.publishedWindow !== undefined &&
    record.publishedWindow.precision !== "unknown";
  if (record.publishedAt) {
    const dateOnly = isDateOnlyRecordTimestamp(record.publishedAt, record);
    const window =
      hasWindow && record.publishedWindow
        ? record.publishedWindow
        : dateOnly
          ? (createDateOnlyPublicationWindow(record.publishedAt.slice(0, 10)) ??
            createExactPublicationWindow(record.publishedAt))
          : createExactPublicationWindow(record.publishedAt);
    const state: "confirmed" | "inferred" =
      window.precision === "relative" || window.precision === "approximate"
        ? "inferred"
        : (explicit ?? "confirmed");
    return {
      conflicting: false,
      obs: {
        recordIndex,
        state,
        publishedAt: record.publishedAt,
        window,
        hadExplicitWindow: record.publishedWindow !== undefined,
      },
    };
  }
  if (hasWindow && record.publishedWindow) {
    const state: "confirmed" | "inferred" =
      record.publishedWindow.precision === "relative" ||
      record.publishedWindow.precision === "approximate"
        ? "inferred"
        : (explicit ?? "confirmed");
    return {
      conflicting: false,
      obs: {
        recordIndex,
        state,
        publishedAt: null,
        window: record.publishedWindow,
        hadExplicitWindow: true,
      },
    };
  }
  if (referenceMs !== undefined && Number.isFinite(referenceMs)) {
    const derivedWindows: PublicationWindow[] = [];
    for (const source of record.sources) {
      const tzEvidence = source.evidence.find(
        (e) => e.field === "source_timezone",
      )?.excerpt;
      const tzOffset = parseTimeZoneOffsetMinutes(tzEvidence);
      for (const ev of source.evidence) {
        if (ev.field === "relative_posted_at") {
          const derived = deriveRelativeTemporalWindow(
            ev.excerpt,
            referenceMs,
            tzOffset !== null ? { timeZoneOffset: tzOffset } : undefined,
          );
          if (derived.precision !== "unknown") {
            derivedWindows.push(derived);
          }
        }
      }
    }
    if (derivedWindows.length === 1) {
      return {
        conflicting: false,
        obs: {
          recordIndex,
          state: "inferred",
          publishedAt: null,
          window: derivedWindows[0]!,
          hadExplicitWindow: true,
        },
      };
    }
    if (derivedWindows.length > 1) {
      const intersected = intersectPublicationWindows(derivedWindows);
      if (!intersected) return { conflicting: true };
      return {
        conflicting: false,
        obs: {
          recordIndex,
          state: "inferred",
          publishedAt: null,
          window: intersected,
          hadExplicitWindow: true,
        },
      };
    }
  }
  return { conflicting: false };
}

function reconcileTemporalSet(observations: TemporalRecordObservation[]): {
  publishedAt: string | null;
  window: PublicationWindow;
  shouldEmitWindow: boolean;
} | null {
  const intersected = intersectPublicationWindows(
    observations.map((o) => o.window),
  );
  if (!intersected) return null;

  const exactObs = observations.filter(
    (o) => o.publishedAt !== null && o.window.precision === "exact",
  );
  if (exactObs.length > 0) {
    const instants = new Set(exactObs.map((o) => Date.parse(o.publishedAt!)));
    if (instants.size > 1) return null;
    const sorted = [...exactObs].sort(
      (a, b) =>
        (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
        (a.publishedAt! < b.publishedAt!
          ? -1
          : a.publishedAt! > b.publishedAt!
            ? 1
            : 0),
    );
    const chosen = sorted[0]!;
    return {
      publishedAt: chosen.publishedAt!,
      window: createExactPublicationWindow(chosen.publishedAt!),
      shouldEmitWindow: observations.some((o) => o.hadExplicitWindow),
    };
  }

  const dateOnlyObs = observations.filter(
    (o) => o.window.precision === "date-only",
  );
  if (dateOnlyObs.length > 0) {
    const dates = new Set(
      dateOnlyObs.map(
        (o) => o.window.originalText ?? o.window.earliest?.slice(0, 10) ?? "",
      ),
    );
    if (dates.size > 1) return null;
    const withTs = dateOnlyObs.find((o) => o.publishedAt !== null);
    return {
      publishedAt: withTs?.publishedAt ?? null,
      window: dateOnlyObs[0]!.window,
      shouldEmitWindow: observations.some((o) => o.hadExplicitWindow),
    };
  }

  return {
    publishedAt: null,
    window: intersected,
    shouldEmitWindow: true,
  };
}

/**
 * Reconcile `publishedAt`, `publishedWindow`, and `fieldStates.publishedAt`
 * deterministically across merged duplicate records without silently dropping
 * conflicting temporal windows.
 */
export function reconcilePublicationTemporal(
  records: JobOpportunity[],
  referenceMs?: number,
): ReconciledTemporalResult {
  const observations: TemporalRecordObservation[] = [];
  let anyConflicting = false;

  for (let i = 0; i < records.length; i++) {
    const { obs, conflicting } = extractRecordTemporalObservation(
      records[i]!,
      i,
      referenceMs,
    );
    if (conflicting) anyConflicting = true;
    if (obs) observations.push(obs);
  }

  if (observations.length === 0) {
    const anyExplicitUnknown = records.some(
      (r) => r.fieldStates?.publishedAt === "unknown",
    );
    return {
      publishedAt: null,
      state: anyConflicting
        ? "conflicting"
        : anyExplicitUnknown
          ? "unknown"
          : null,
      extraEvidence: [],
    };
  }

  const describeObs = (o: TemporalRecordObservation) =>
    o.publishedAt ??
    o.window.originalText ??
    `${o.window.earliest ?? "?"}..${o.window.latest ?? "?"}`;

  const conflictAll = (): ReconciledTemporalResult => ({
    publishedAt: null,
    state: "conflicting",
    extraEvidence: observations.map((o) => ({
      recordIndex: o.recordIndex,
      field: "publishedAt",
      excerpt: describeObs(o),
      status: "conflicting",
    })),
  });

  if (anyConflicting) return conflictAll();

  const reconciledAll = reconcileTemporalSet(observations);
  if (reconciledAll !== null) {
    const state: FieldState =
      reconciledAll.window.precision === "relative" ||
      reconciledAll.window.precision === "approximate"
        ? "inferred"
        : observations.some((o) => o.state === "confirmed")
          ? "confirmed"
          : "inferred";
    return {
      publishedAt: reconciledAll.publishedAt,
      ...(reconciledAll.shouldEmitWindow
        ? { publishedWindow: reconciledAll.window }
        : {}),
      state,
      extraEvidence: [],
    };
  }

  // Disagreement exists: apply confirmed-over-inferred precedence without discarding contradiction.
  const confirmed = observations.filter((o) => o.state === "confirmed");
  const inferred = observations.filter((o) => o.state === "inferred");
  const reconciledConfirmed =
    confirmed.length > 0 ? reconcileTemporalSet(confirmed) : null;

  if (reconciledConfirmed !== null && inferred.length > 0) {
    const extraEvidence: ReconciledTemporalResult["extraEvidence"] = [];
    for (const obs of inferred) {
      if (reconcileTemporalSet([...confirmed, obs]) === null) {
        extraEvidence.push({
          recordIndex: obs.recordIndex,
          field: "publishedAt",
          excerpt: describeObs(obs),
          status: "conflicting",
        });
      }
    }
    for (const obs of confirmed) {
      extraEvidence.push({
        recordIndex: obs.recordIndex,
        field: "publishedAt",
        excerpt: describeObs(obs),
        status: "confirmed",
      });
    }
    return {
      publishedAt: reconciledConfirmed.publishedAt,
      ...(reconciledConfirmed.shouldEmitWindow
        ? { publishedWindow: reconciledConfirmed.window }
        : {}),
      state: "inferred",
      extraEvidence,
    };
  }

  return conflictAll();
}

export type TemporalEvaluation =
  | "confirmed-match"
  | "confirmed-mismatch"
  | "inferred-match"
  | "inferred-mismatch"
  | "unknown"
  | "conflicting";

/**
 * Evaluate a bounded publication interval against an optional [fromMs, untilMs]
 * filter window. When an imprecise interval overlaps a filter boundary without
 * proving inclusion or exclusion, returns `"unknown"` so strict/confirmed-only
 * exclude it while `"include"` retains it as uncertain.
 */
export function evaluatePublicationWindow(
  window: PublicationWindow,
  state: FieldState,
  fromMs: number | null,
  untilMs: number | null,
): TemporalEvaluation {
  if (state === "conflicting") return "conflicting";
  if (state === "unknown" || window.precision === "unknown") return "unknown";
  if (window.earliest === null && window.latest === null) return "unknown";

  const earliest =
    window.earliest !== null ? Date.parse(window.earliest) : -Infinity;
  const latest = window.latest !== null ? Date.parse(window.latest) : Infinity;
  if (Number.isNaN(earliest) || Number.isNaN(latest)) return "unknown";

  const isExactOrDateConfirmed =
    state === "confirmed" &&
    (window.precision === "exact" || window.precision === "date-only");

  // Completely outside requested range.
  if (
    (fromMs !== null && latest < fromMs) ||
    (untilMs !== null && earliest > untilMs)
  ) {
    return isExactOrDateConfirmed ? "confirmed-mismatch" : "inferred-mismatch";
  }

  // Completely inside requested range.
  const satisfiesFrom = fromMs === null || earliest >= fromMs;
  const satisfiesUntil = untilMs === null || latest <= untilMs;
  if (satisfiesFrom && satisfiesUntil) {
    return isExactOrDateConfirmed ? "confirmed-match" : "inferred-match";
  }

  // Partial overlap across boundary: cannot prove match or mismatch.
  return "unknown";
}

/**
 * Classify a job's publication temporal status relative to an optional
 * requested `[fromMs, untilMs]` publication window. Explicitly separates
 * boundary-overlapping intervals (`possibly-in-window`) from genuinely unknown
 * publication dates (`unknown`) and verified vs inferred recency.
 */
export function classifyTemporalStatus(
  window: PublicationWindow,
  state: FieldState,
  fromMs: number | null,
  untilMs: number | null,
): TemporalStatus {
  if (state === "conflicting") return "conflicting";
  if (state === "unknown" || window.precision === "unknown") return "unknown";
  if (window.earliest === null && window.latest === null) return "unknown";

  const earliest =
    window.earliest !== null ? Date.parse(window.earliest) : -Infinity;
  const latest = window.latest !== null ? Date.parse(window.latest) : Infinity;
  if (Number.isNaN(earliest) || Number.isNaN(latest)) return "unknown";

  const isExactOrDateConfirmed =
    state === "confirmed" &&
    (window.precision === "exact" || window.precision === "date-only");

  if (fromMs === null && untilMs === null) {
    return isExactOrDateConfirmed ? "verified-in-window" : "inferred-in-window";
  }

  if (
    (fromMs !== null && latest < fromMs) ||
    (untilMs !== null && earliest > untilMs)
  ) {
    return isExactOrDateConfirmed
      ? "verified-outside-window"
      : "inferred-outside-window";
  }

  const satisfiesFrom = fromMs === null || earliest >= fromMs;
  const satisfiesUntil = untilMs === null || latest <= untilMs;
  if (satisfiesFrom && satisfiesUntil) {
    return isExactOrDateConfirmed ? "verified-in-window" : "inferred-in-window";
  }

  return "possibly-in-window";
}

export function publicationRecencyScore(
  window: PublicationWindow,
  state: FieldState,
  referenceMs: number,
  neutralWhenUnknown: boolean,
): number {
  if (
    state === "unknown" ||
    state === "conflicting" ||
    window.precision === "unknown"
  ) {
    return neutralWhenUnknown ? 0.5 : 0;
  }
  if (
    neutralWhenUnknown &&
    state !== "confirmed" &&
    window.precision !== "relative"
  ) {
    return 0.5;
  }
  const earliest =
    window.earliest !== null ? Date.parse(window.earliest) : null;
  const latest = window.latest !== null ? Date.parse(window.latest) : null;
  let representativeMs: number | null = null;
  if (earliest !== null && latest !== null) {
    representativeMs = (earliest + latest) / 2;
  } else if (latest !== null) {
    representativeMs = latest;
  } else if (earliest !== null) {
    representativeMs = earliest;
  }
  if (representativeMs === null || !Number.isFinite(representativeMs)) {
    return neutralWhenUnknown ? 0.5 : 0;
  }
  const age = referenceMs - representativeMs;
  if (age < 0) return neutralWhenUnknown ? 0.5 : 0;
  return Math.max(0, Math.min(1, 1 - age / (30 * DAY_MS)));
}
