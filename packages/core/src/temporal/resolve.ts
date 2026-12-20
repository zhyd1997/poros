import type { FieldState, JobOpportunity } from "../result.js";
import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  isValidIsoCalendarDate,
} from "./calendar.js";
import { deriveRelativeTemporalWindow } from "./relative.js";
import type { PublicationWindow } from "./schema.js";
import { parseTimeZoneOffsetMinutes } from "./timezone.js";
import { intersectPublicationWindows } from "./windows.js";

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
  const fromPublishedAt = resolvePublishedAtWindow(
    job,
    effectivePublishedState,
  );
  if (fromPublishedAt) return fromPublishedAt;
  return resolveRelativeEvidenceWindow(job, referenceMs);
}

function resolvePublishedAtWindow(
  job: JobOpportunity,
  effectivePublishedState: FieldState,
): { window: PublicationWindow; state: FieldState } | null {
  if (!job.publishedAt || effectivePublishedState === "unknown") return null;
  const datePart = job.publishedAt.slice(0, 10);
  if (
    !isValidIsoCalendarDate(datePart) ||
    !Number.isFinite(Date.parse(job.publishedAt))
  ) {
    return null;
  }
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

function resolveRelativeEvidenceWindow(
  job: JobOpportunity,
  referenceMs: number,
): { window: PublicationWindow; state: FieldState } {
  // Collect ALL relative publication evidence across sources (reconciling overlaps vs conflicts).
  const derivedWindows: PublicationWindow[] = [];
  for (const source of job.sources) {
    const tzEvidence = source.evidence.find(
      (e) => e.field === "source_timezone",
    )?.excerpt;
    const tzOffset = parseTimeZoneOffsetMinutes(tzEvidence);
    for (const ev of source.evidence) {
      if (ev.field !== "relative_posted_at") continue;
      const derived = deriveRelativeTemporalWindow(
        ev.excerpt,
        referenceMs,
        tzOffset !== null ? { timeZoneOffset: tzOffset } : undefined,
      );
      if (derived.precision !== "unknown") derivedWindows.push(derived);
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
