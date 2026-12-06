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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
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

/**
 * Parse well-understood relative publication phrases against the search
 * execution's fixed reference timestamp. Ambiguous or unsupported strings
 * remain `"unknown"` rather than inventing exact timestamps.
 */
export function deriveRelativeTemporalWindow(
  phrase: string,
  referenceMs: number,
): PublicationWindow {
  const cleaned = phrase.normalize("NFKC").trim().replace(/\s+/g, " ");
  const lower = cleaned.toLowerCase();
  const unknown: PublicationWindow = {
    precision: "unknown",
    earliest: null,
    latest: null,
    ...(cleaned ? { originalText: cleaned.slice(0, 128) } : {}),
  };
  if (!cleaned || !Number.isFinite(referenceMs)) return unknown;

  if (/^(?:just\s+posted|just\s+now|moments?\s+ago|刚刚|刚才)$/i.test(lower)) {
    return {
      precision: "relative",
      earliest: new Date(referenceMs - HOUR_MS).toISOString(),
      latest: new Date(referenceMs).toISOString(),
      originalText: cleaned.slice(0, 128),
    };
  }
  if (/^(?:today|今天)$/i.test(lower)) {
    return {
      precision: "relative",
      earliest: new Date(referenceMs - DAY_MS).toISOString(),
      latest: new Date(referenceMs).toISOString(),
      originalText: cleaned.slice(0, 128),
    };
  }
  if (/^(?:yesterday|昨天)$/i.test(lower)) {
    return {
      precision: "relative",
      earliest: new Date(referenceMs - 2 * DAY_MS).toISOString(),
      latest: new Date(referenceMs - DAY_MS).toISOString(),
      originalText: cleaned.slice(0, 128),
    };
  }

  // Open-ended older phrases like "30+ days ago" or "over 30 days ago".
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
      originalText: cleaned.slice(0, 128),
    };
  }

  // Standard English relative phrases: "2 days ago", "14 hours ago", "an hour ago", "a week ago".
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
      originalText: cleaned.slice(0, 128),
    };
  }

  // Standard Chinese relative phrases: "2天前", "12小时前", "30分钟前", "1周前".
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
      originalText: cleaned.slice(0, 128),
    };
  }

  return unknown;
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
  // Check for relative publication evidence (e.g. SerpApi "2 days ago") without fabricating publishedAt.
  for (const source of job.sources) {
    for (const ev of source.evidence) {
      if (ev.field === "relative_posted_at") {
        const derived = deriveRelativeTemporalWindow(ev.excerpt, referenceMs);
        if (derived.precision !== "unknown") {
          return { window: derived, state: "inferred" };
        }
      }
    }
  }
  return {
    window: { precision: "unknown", earliest: null, latest: null },
    state: "unknown",
  };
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
