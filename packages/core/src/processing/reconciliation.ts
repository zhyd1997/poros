import type {
  FieldState,
  JobOpportunity,
  ListingAvailability,
} from "../result.js";
import type { UrlCache } from "./identity.js";
import { reconcileGeoEligibility } from "../geography.js";
import {
  attachSearchableContent,
  mergeSearchableContents,
} from "../keywords.js";
import { reconcilePublicationTemporal } from "../temporal.js";
import { reconcileLocations, reconcileSalaries } from "./compatibility.js";
import {
  assembleDedupedSources,
  createEvidenceCollector,
  type EvidenceCollector,
} from "./evidence.js";
import {
  collectObservations,
  exactReconcile,
  reconcileApplicationUrl,
  reconcileCompanyObs,
  reconcileExcerpt,
  reconcileSkills,
  reconcileUpdatedAt,
  type Observation,
} from "./field-reconcilers.js";
import {
  compare,
  effectiveCandidateClassificationState,
  hasKnownValue,
} from "./shared.js";

function recordSortKey(record: JobOpportunity): string {
  const s = record.sources[0];
  const evidenceKey = s?.evidence?.length
    ? [...s.evidence]
        .map((e) => JSON.stringify([e.field, e.excerpt, e.status ?? ""]))
        .sort()
    : [];
  return JSON.stringify([
    s?.provider ?? "",
    s?.postingId ?? "",
    s?.employerRequisitionId ?? "",
    s?.url ?? "",
    s?.retrievedAt ?? "",
    record.title,
    evidenceKey,
  ]);
}

function reconcileListingAvailability(
  records: readonly JobOpportunity[],
): ListingAvailability | undefined {
  const states = records
    .map((r) => r.listingAvailability)
    .filter((s): s is ListingAvailability => s !== undefined);
  if (states.length === 0) return undefined;
  for (const state of ["removed", "expired", "closed", "open"] as const) {
    if (states.includes(state)) return state;
  }
  return "unknown";
}

function mergeExtraFieldStates(
  records: readonly JobOpportunity[],
  mergedStates: Record<string, FieldState>,
): void {
  for (const record of records) {
    if (!record.fieldStates) continue;
    for (const [field, state] of Object.entries(record.fieldStates)) {
      const current = mergedStates[field];
      if (!current || current === "unknown") mergedStates[field] = state;
      else if (current === "inferred" && state === "confirmed") {
        mergedStates[field] = "confirmed";
      }
    }
  }
}

function recordConfirmedInferredConflict<
  K extends keyof JobOpportunity,
>(params: {
  confirmed: Observation<NonNullable<JobOpportunity[K]>>[];
  inferred: Observation<NonNullable<JobOpportunity[K]>>[];
  reconcile: (
    obs: Observation<NonNullable<JobOpportunity[K]>>[],
  ) => NonNullable<JobOpportunity[K]> | null;
  key: K;
  evidence: EvidenceCollector;
}): void {
  const { confirmed, inferred, reconcile, key, evidence } = params;
  for (const obs of inferred) {
    if (reconcile([...confirmed, obs]) === null) {
      evidence.add(
        obs.recordIndex,
        key,
        JSON.stringify(obs.value),
        "conflicting",
      );
    }
  }
  for (const obs of confirmed) {
    evidence.add(obs.recordIndex, key, JSON.stringify(obs.value), "confirmed");
  }
}

function reconcileWithPrecedence<K extends keyof JobOpportunity>(params: {
  records: readonly JobOpportunity[];
  job: JobOpportunity;
  mergedStates: Record<string, FieldState>;
  evidence: EvidenceCollector;
  key: K;
  reconcile: (
    obs: Observation<NonNullable<JobOpportunity[K]>>[],
  ) => NonNullable<JobOpportunity[K]> | null;
}): void {
  const { records, job, mergedStates, evidence, key, reconcile } = params;
  const { observations, anyConflicting } = collectObservations(records, key);
  if (observations.length === 0) {
    job[key] = null as JobOpportunity[K];
    if (anyConflicting) mergedStates[key] = "conflicting";
    return;
  }

  const reconciledAll = reconcile(observations);
  if (reconciledAll !== null && !anyConflicting) {
    job[key] = reconciledAll;
    mergedStates[key] = observations.some((o) => o.state === "confirmed")
      ? "confirmed"
      : "inferred";
    return;
  }

  const confirmed = observations.filter((o) => o.state === "confirmed");
  const inferred = observations.filter((o) => o.state === "inferred");
  const reconciledConfirmed =
    confirmed.length > 0 ? reconcile(confirmed) : null;

  if (reconciledConfirmed !== null && !anyConflicting && inferred.length > 0) {
    job[key] = reconciledConfirmed;
    mergedStates[key] = "inferred";
    recordConfirmedInferredConflict({
      confirmed,
      inferred,
      reconcile,
      key,
      evidence,
    });
    return;
  }

  job[key] = null as JobOpportunity[K];
  mergedStates[key] = "conflicting";
  for (const obs of observations) {
    evidence.add(
      obs.recordIndex,
      key,
      JSON.stringify(obs.value),
      "conflicting",
    );
  }
}

function reconcileTemporalField(
  records: JobOpportunity[],
  job: JobOpportunity,
  mergedStates: Record<string, FieldState>,
  evidence: EvidenceCollector,
  referenceMs?: number,
): void {
  const reconciledTime = reconcilePublicationTemporal(records, referenceMs);
  job.publishedAt = reconciledTime.publishedAt;
  if (reconciledTime.publishedWindow) {
    job.publishedWindow = reconciledTime.publishedWindow;
  } else {
    delete job.publishedWindow;
  }
  if (reconciledTime.state !== null) {
    mergedStates.publishedAt = reconciledTime.state;
  } else {
    delete mergedStates.publishedAt;
  }
  for (const ev of reconciledTime.extraEvidence) {
    evidence.add(ev.recordIndex, ev.field, ev.excerpt, ev.status);
  }
}

function reconcileGeoField(
  records: JobOpportunity[],
  job: JobOpportunity,
  mergedStates: Record<string, FieldState>,
  evidence: EvidenceCollector,
): void {
  const reconciledGeo = reconcileGeoEligibility(records);
  job.geoRestrictions = reconciledGeo.geoRestrictions;
  if (reconciledGeo.geoEligibility) {
    job.geoEligibility = reconciledGeo.geoEligibility;
  } else {
    delete job.geoEligibility;
  }
  delete mergedStates.geoEligibility;
  if (reconciledGeo.state !== null) {
    mergedStates.geoRestrictions = reconciledGeo.state;
    if (reconciledGeo.geoEligibility) {
      mergedStates.geoEligibility = reconciledGeo.state;
    }
  } else {
    delete mergedStates.geoRestrictions;
  }
  for (const ev of reconciledGeo.extraEvidence) {
    evidence.add(ev.recordIndex, ev.field, ev.excerpt, ev.status);
  }
}

function reconcileCandidateClassification(
  records: readonly JobOpportunity[],
  mergedStates: Record<string, FieldState>,
): void {
  const anyExplicitCls = records.some(
    (r) =>
      r.fieldStates?.candidateClassification !== undefined ||
      r.sources.some((s) =>
        s.evidence.some((e) => e.field === "candidate_kind"),
      ),
  );
  if (!anyExplicitCls) return;
  const states = records.map(
    (r) => effectiveCandidateClassificationState(r) ?? "confirmed",
  );
  for (const state of [
    "confirmed",
    "inferred",
    "conflicting",
    "unknown",
  ] as const) {
    if (states.includes(state)) {
      mergedStates.candidateClassification = state;
      return;
    }
  }
}

function finalizeFieldStates(
  job: JobOpportunity,
  mergedStates: Record<string, FieldState>,
): void {
  for (const [field, state] of Object.entries(mergedStates)) {
    const isPositive = state === "confirmed" || state === "inferred";
    const hasPublishedWindow =
      field === "publishedAt" &&
      job.publishedWindow !== undefined &&
      job.publishedWindow.precision !== "unknown";
    if (
      isPositive &&
      field in job &&
      !hasKnownValue(job[field as keyof JobOpportunity]) &&
      !hasPublishedWindow
    ) {
      delete mergedStates[field];
    }
  }
  if (Object.keys(mergedStates).length > 0) job.fieldStates = mergedStates;
}

const EXACT_RECONCILE_FIELDS = [
  "remoteEligible",
  "visaSponsorship",
  "timezones",
  "workingHourOverlap",
  "employmentTypes",
  "language",
  "seniority",
] as const;

export function mergeJobs(
  rawRecords: JobOpportunity[],
  urls: UrlCache,
  disputed: ReadonlySet<string>,
  referenceMs?: number,
): JobOpportunity {
  const records = [...rawRecords].sort((a, b) =>
    compare(recordSortKey(a), recordSortKey(b)),
  );
  const job: JobOpportunity = {
    ...records[0]!,
    fieldStates: undefined,
    sources: [],
  };
  const explicitIds = new Set(
    records.flatMap((r) => (r.id?.trim() ? [r.id] : [])),
  );
  if (explicitIds.size === 1) job.id = [...explicitIds][0]!;
  else delete job.id;
  const availability = reconcileListingAvailability(records);
  if (availability !== undefined) job.listingAvailability = availability;
  else delete job.listingAvailability;

  const mergedStates: Record<string, FieldState> = {};
  const evidence = createEvidenceCollector();

  mergeExtraFieldStates(records, mergedStates);
  reconcileSkills(records, job, mergedStates);
  reconcileExcerpt(records, job);
  reconcileApplicationUrl(records, job, urls, disputed);
  reconcileUpdatedAt(records, job, mergedStates, evidence);

  reconcileWithPrecedence({
    records,
    job,
    mergedStates,
    evidence,
    key: "company",
    reconcile: reconcileCompanyObs,
  });
  reconcileTemporalField(records, job, mergedStates, evidence, referenceMs);
  reconcileWithPrecedence({
    records,
    job,
    mergedStates,
    evidence,
    key: "locations",
    reconcile: (obs) => reconcileLocations(obs.map((o) => o.value)),
  });
  reconcileWithPrecedence({
    records,
    job,
    mergedStates,
    evidence,
    key: "salary",
    reconcile: (obs) => reconcileSalaries(obs.map((o) => o.value)),
  });
  for (const key of EXACT_RECONCILE_FIELDS) {
    reconcileWithPrecedence({
      records,
      job,
      mergedStates,
      evidence,
      key,
      reconcile: exactReconcile,
    });
  }
  reconcileGeoField(records, job, mergedStates, evidence);
  reconcileCandidateClassification(records, mergedStates);
  finalizeFieldStates(job, mergedStates);

  job.sources = assembleDedupedSources(records, evidence);
  const mergedSearchable = mergeSearchableContents(records);
  if (mergedSearchable) attachSearchableContent(job, mergedSearchable);
  return job;
}
