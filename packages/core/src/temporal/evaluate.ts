import type { FieldState } from "../result.js";
import { DAY_MS } from "./constants.js";
import type { PublicationWindow, TemporalStatus } from "./schema.js";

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
