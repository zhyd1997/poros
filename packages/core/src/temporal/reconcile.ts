import type { FieldState, JobOpportunity } from "../result.js";
import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
} from "./calendar.js";
import { deriveRelativeTemporalWindow } from "./relative.js";
import type { PublicationWindow } from "./schema.js";
import { parseTimeZoneOffsetMinutes } from "./timezone.js";
import { intersectPublicationWindows } from "./windows.js";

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
    return observationFromRelativeEvidence(record, recordIndex, referenceMs);
  }
  return { conflicting: false };
}

function observationFromRelativeEvidence(
  record: JobOpportunity,
  recordIndex: number,
  referenceMs: number,
): { obs?: TemporalRecordObservation; conflicting: boolean } {
  const derivedWindows: PublicationWindow[] = [];
  for (const source of record.sources) {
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
