import { z } from "zod";
import type { FieldState } from "../result.js";
import { DAY_MS, type PublicationWindow } from "./calendar.js";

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

export type TemporalEvaluation =
  | "confirmed-match"
  | "confirmed-mismatch"
  | "inferred-match"
  | "inferred-mismatch"
  | "unknown"
  | "conflicting";

function parseBoundedWindow(
  window: PublicationWindow,
  state: FieldState,
):
  | { kind: "conflicting" | "unknown" }
  | { kind: "bounded"; earliest: number; latest: number; verified: boolean } {
  if (state === "conflicting") return { kind: "conflicting" };
  if (state === "unknown" || window.precision === "unknown") {
    return { kind: "unknown" };
  }
  if (window.earliest === null && window.latest === null) {
    return { kind: "unknown" };
  }
  const earliest =
    window.earliest !== null ? Date.parse(window.earliest) : -Infinity;
  const latest = window.latest !== null ? Date.parse(window.latest) : Infinity;
  if (Number.isNaN(earliest) || Number.isNaN(latest)) {
    return { kind: "unknown" };
  }
  const verified =
    state === "confirmed" &&
    (window.precision === "exact" || window.precision === "date-only");
  return { kind: "bounded", earliest, latest, verified };
}

type RangeRelation =
  | { kind: "conflicting" }
  | { kind: "unknown" }
  | { kind: "outside" | "inside" | "overlap"; verified: boolean };

function classifyRangeRelation(
  window: PublicationWindow,
  state: FieldState,
  fromMs: number | null,
  untilMs: number | null,
): RangeRelation {
  const parsed = parseBoundedWindow(window, state);
  if (parsed.kind !== "bounded") return parsed;
  const { earliest, latest, verified } = parsed;
  if (
    (fromMs !== null && latest < fromMs) ||
    (untilMs !== null && earliest > untilMs)
  ) {
    return { kind: "outside", verified };
  }
  const inside =
    (fromMs === null || earliest >= fromMs) &&
    (untilMs === null || latest <= untilMs);
  return { kind: inside ? "inside" : "overlap", verified };
}

export function evaluatePublicationWindow(
  window: PublicationWindow,
  state: FieldState,
  fromMs: number | null,
  untilMs: number | null,
): TemporalEvaluation {
  const rel = classifyRangeRelation(window, state, fromMs, untilMs);
  if (rel.kind === "conflicting" || rel.kind === "unknown") return rel.kind;
  if (rel.kind === "outside") {
    return rel.verified ? "confirmed-mismatch" : "inferred-mismatch";
  }
  if (rel.kind === "inside") {
    return rel.verified ? "confirmed-match" : "inferred-match";
  }
  return "unknown";
}

export function classifyTemporalStatus(
  window: PublicationWindow,
  state: FieldState,
  fromMs: number | null,
  untilMs: number | null,
): TemporalStatus {
  const rel = classifyRangeRelation(window, state, fromMs, untilMs);
  if (rel.kind === "conflicting" || rel.kind === "unknown") return rel.kind;
  if (fromMs === null && untilMs === null) {
    return rel.verified ? "verified-in-window" : "inferred-in-window";
  }
  if (rel.kind === "outside") {
    return rel.verified ? "verified-outside-window" : "inferred-outside-window";
  }
  if (rel.kind === "inside") {
    return rel.verified ? "verified-in-window" : "inferred-in-window";
  }
  return "possibly-in-window";
}

function windowMidpointMs(window: PublicationWindow): number | null {
  const earliest =
    window.earliest !== null ? Date.parse(window.earliest) : null;
  const latest = window.latest !== null ? Date.parse(window.latest) : null;
  if (earliest !== null && latest !== null) return (earliest + latest) / 2;
  return latest ?? earliest;
}

export function publicationRecencyScore(
  window: PublicationWindow,
  state: FieldState,
  referenceMs: number,
  neutralWhenUnknown: boolean,
): number {
  const neutral = neutralWhenUnknown ? 0.5 : 0;
  if (
    state === "unknown" ||
    state === "conflicting" ||
    window.precision === "unknown"
  ) {
    return neutral;
  }
  if (
    neutralWhenUnknown &&
    state !== "confirmed" &&
    window.precision !== "relative"
  ) {
    return 0.5;
  }
  const representativeMs = windowMidpointMs(window);
  if (representativeMs === null || !Number.isFinite(representativeMs)) {
    return neutral;
  }
  const age = referenceMs - representativeMs;
  if (age < 0) return neutral;
  return Math.max(0, Math.min(1, 1 - age / (30 * DAY_MS)));
}
