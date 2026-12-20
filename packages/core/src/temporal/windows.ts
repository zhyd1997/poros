import type { FieldState, JobOpportunity } from "../result.js";
import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  isValidIsoCalendarDate,
  parseTimeZoneOffsetMinutes,
  type PublicationWindow,
} from "./calendar.js";
import { deriveRelativeTemporalWindow } from "./relative.js";

export function windowBoundsMs(win: PublicationWindow): {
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

const PRECISION_RANK: Readonly<Record<PublicationWindow["precision"], number>> =
  {
    unknown: 0,
    approximate: 1,
    relative: 2,
    "date-only": 3,
    exact: 4,
  };

function pushUniqueText(texts: string[], value: string | undefined): void {
  if (value && !texts.includes(value)) texts.push(value);
}

export function intersectPublicationWindows(
  windows: PublicationWindow[],
): PublicationWindow | null {
  let maxEarliest = -Infinity;
  let minLatest = Infinity;
  let precision: PublicationWindow["precision"] = "approximate";
  const texts: string[] = [];

  for (const win of windows) {
    const bounds = windowBoundsMs(win);
    if (!bounds) return null;
    maxEarliest = Math.max(maxEarliest, bounds.earliest);
    minLatest = Math.min(minLatest, bounds.latest);
    if (PRECISION_RANK[win.precision] > PRECISION_RANK[precision]) {
      precision = win.precision;
    }
    pushUniqueText(texts, win.originalText);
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

export function collectRelativeWindowsFromSources(
  sources: JobOpportunity["sources"],
  referenceMs: number,
): PublicationWindow[] {
  const derivedWindows: PublicationWindow[] = [];
  for (const source of sources) {
    const tzEvidence = source.evidence.find(
      (e) => e.field === "source_timezone",
    )?.excerpt;
    const tzOffset = parseTimeZoneOffsetMinutes(tzEvidence);
    const options =
      tzOffset !== null ? { timeZoneOffset: tzOffset } : undefined;
    for (const ev of source.evidence) {
      if (ev.field !== "relative_posted_at") continue;
      const derived = deriveRelativeTemporalWindow(
        ev.excerpt,
        referenceMs,
        options,
      );
      if (derived.precision !== "unknown") derivedWindows.push(derived);
    }
  }
  return derivedWindows;
}

const UNKNOWN_WINDOW: PublicationWindow = {
  precision: "unknown",
  earliest: null,
  latest: null,
};

function resolveWindowFromPublishedAt(
  job: JobOpportunity,
  effectiveState: FieldState,
): { window: PublicationWindow; state: FieldState } | null {
  if (!job.publishedAt || effectiveState === "unknown") return null;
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
    if (dateWin) return { window: dateWin, state: effectiveState };
  }
  return {
    window: createExactPublicationWindow(job.publishedAt),
    state: effectiveState,
  };
}

function windowStateFor(
  precision: PublicationWindow["precision"],
  fallback: FieldState,
): FieldState {
  if (precision === "relative" || precision === "approximate") {
    return "inferred";
  }
  return fallback === "unknown" ? "confirmed" : fallback;
}

/**
 * Resolve a job's publication temporal window using only publication evidence.
 */
export function resolveJobPublicationWindow(
  job: JobOpportunity,
  referenceMs: number,
  effectivePublishedState: FieldState,
): { window: PublicationWindow; state: FieldState } {
  if (effectivePublishedState === "conflicting") {
    return { window: UNKNOWN_WINDOW, state: "conflicting" };
  }
  if (job.fieldStates?.publishedAt === "unknown") {
    return { window: UNKNOWN_WINDOW, state: "unknown" };
  }
  if (job.publishedWindow && job.publishedWindow.precision !== "unknown") {
    return {
      window: job.publishedWindow,
      state: windowStateFor(
        job.publishedWindow.precision,
        effectivePublishedState,
      ),
    };
  }
  const fromTs = resolveWindowFromPublishedAt(job, effectivePublishedState);
  if (fromTs) return fromTs;

  const derived = collectRelativeWindowsFromSources(job.sources, referenceMs);
  if (derived.length === 1) return { window: derived[0]!, state: "inferred" };
  if (derived.length > 1) {
    const intersected = intersectPublicationWindows(derived);
    return intersected
      ? { window: intersected, state: "inferred" }
      : { window: UNKNOWN_WINDOW, state: "conflicting" };
  }
  return { window: UNKNOWN_WINDOW, state: "unknown" };
}
