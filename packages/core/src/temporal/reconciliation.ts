import type { FieldState, JobOpportunity } from "../result.js";
import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
  type PublicationWindow,
} from "./calendar.js";
import {
  collectRelativeWindowsFromSources,
  intersectPublicationWindows,
} from "./windows.js";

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

function obsStateFor(
  precision: PublicationWindow["precision"],
  explicit: FieldState | undefined,
): "confirmed" | "inferred" {
  if (precision === "relative" || precision === "approximate") {
    return "inferred";
  }
  return explicit === "inferred" ? "inferred" : "confirmed";
}

function extractRelativeObservation(
  record: JobOpportunity,
  recordIndex: number,
  referenceMs?: number,
): { obs?: TemporalRecordObservation; conflicting: boolean } {
  if (referenceMs === undefined || !Number.isFinite(referenceMs)) {
    return { conflicting: false };
  }
  const derived = collectRelativeWindowsFromSources(
    record.sources,
    referenceMs,
  );
  if (derived.length === 0) return { conflicting: false };
  const window =
    derived.length === 1 ? derived[0]! : intersectPublicationWindows(derived);
  if (!window) return { conflicting: true };
  return {
    conflicting: false,
    obs: {
      recordIndex,
      state: "inferred",
      publishedAt: null,
      window,
      hadExplicitWindow: true,
    },
  };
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
    const window =
      hasWindow && record.publishedWindow
        ? record.publishedWindow
        : isDateOnlyRecordTimestamp(record.publishedAt, record)
          ? (createDateOnlyPublicationWindow(record.publishedAt.slice(0, 10)) ??
            createExactPublicationWindow(record.publishedAt))
          : createExactPublicationWindow(record.publishedAt);
    return {
      conflicting: false,
      obs: {
        recordIndex,
        state: obsStateFor(window.precision, explicit),
        publishedAt: record.publishedAt,
        window,
        hadExplicitWindow: record.publishedWindow !== undefined,
      },
    };
  }
  if (hasWindow && record.publishedWindow) {
    return {
      conflicting: false,
      obs: {
        recordIndex,
        state: obsStateFor(record.publishedWindow.precision, explicit),
        publishedAt: null,
        window: record.publishedWindow,
        hadExplicitWindow: true,
      },
    };
  }
  return extractRelativeObservation(record, recordIndex, referenceMs);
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
    if (new Set(exactObs.map((o) => Date.parse(o.publishedAt!))).size > 1) {
      return null;
    }
    const sorted = [...exactObs].sort(
      (a, b) =>
        (a.state === b.state ? 0 : a.state === "confirmed" ? -1 : 1) ||
        a.publishedAt!.localeCompare(b.publishedAt!),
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
    return {
      publishedAt:
        dateOnlyObs.find((o) => o.publishedAt !== null)?.publishedAt ?? null,
      window: dateOnlyObs[0]!.window,
      shouldEmitWindow: observations.some((o) => o.hadExplicitWindow),
    };
  }
  return { publishedAt: null, window: intersected, shouldEmitWindow: true };
}

function describeObs(o: TemporalRecordObservation): string {
  return (
    o.publishedAt ??
    o.window.originalText ??
    `${o.window.earliest ?? "?"}..${o.window.latest ?? "?"}`
  );
}

function conflictAllResult(
  observations: readonly TemporalRecordObservation[],
): ReconciledTemporalResult {
  return {
    publishedAt: null,
    state: "conflicting",
    extraEvidence: observations.map((o) => ({
      recordIndex: o.recordIndex,
      field: "publishedAt",
      excerpt: describeObs(o),
      status: "conflicting",
    })),
  };
}

function resolveDisagreement(
  observations: readonly TemporalRecordObservation[],
): ReconciledTemporalResult {
  const confirmed = observations.filter((o) => o.state === "confirmed");
  const inferred = observations.filter((o) => o.state === "inferred");
  const reconciledConfirmed =
    confirmed.length > 0 ? reconcileTemporalSet(confirmed) : null;
  if (reconciledConfirmed === null || inferred.length === 0) {
    return conflictAllResult(observations);
  }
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

function emptyTemporalResult(
  records: readonly JobOpportunity[],
  anyConflicting: boolean,
): ReconciledTemporalResult {
  const anyUnknown = records.some(
    (r) => r.fieldStates?.publishedAt === "unknown",
  );
  return {
    publishedAt: null,
    state: anyConflicting ? "conflicting" : anyUnknown ? "unknown" : null,
    extraEvidence: [],
  };
}

function resolveReconciledState(
  precision: PublicationWindow["precision"],
  observations: readonly TemporalRecordObservation[],
): FieldState {
  if (precision === "relative" || precision === "approximate") {
    return "inferred";
  }
  return observations.some((o) => o.state === "confirmed")
    ? "confirmed"
    : "inferred";
}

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
    return emptyTemporalResult(records, anyConflicting);
  }
  if (anyConflicting) return conflictAllResult(observations);

  const reconciledAll = reconcileTemporalSet(observations);
  if (reconciledAll === null) return resolveDisagreement(observations);
  return {
    publishedAt: reconciledAll.publishedAt,
    ...(reconciledAll.shouldEmitWindow
      ? { publishedWindow: reconciledAll.window }
      : {}),
    state: resolveReconciledState(reconciledAll.window.precision, observations),
    extraEvidence: [],
  };
}
