import type { FieldState, JobOpportunity } from "../result.js";
import { hasMeaningfulGeoEligibility, type GeoEligibility } from "./aliases.js";
import {
  resolveEffectiveGeoEligibility,
  type EffectiveGeoEligibility,
} from "./effective.js";
import { effectiveGeoFieldState } from "./evaluation.js";

interface GeoObservation {
  recordIndex: number;
  state: "confirmed" | "inferred";
  effective: EffectiveGeoEligibility;
  hasInclusion: boolean;
  inclusionKey: string;
  exclusionsState: "present" | "confirmed-none" | "unspecified";
  exclusionKey: string;
  wordings: string[];
  hadStructured: boolean;
  rawLegacy: string[] | null;
}

export interface ReconciledGeoResult {
  geoRestrictions: string[] | null;
  geoEligibility?: GeoEligibility;
  state: FieldState | null;
  extraEvidence: {
    recordIndex: number;
    field: string;
    excerpt: string;
    status: FieldState;
  }[];
}

function geoInclusionSignature(eff: EffectiveGeoEligibility): string {
  return JSON.stringify({
    worldwide: eff.worldwide,
    allowedCountries: [...eff.allowedCountries].sort(),
    allowedRegions: [...eff.allowedRegions].sort(),
    allowedOther: [...eff.allowedOther].sort(),
  });
}

function scopeIsStrictlyBroader(
  broader: EffectiveGeoEligibility,
  narrower: EffectiveGeoEligibility,
): boolean {
  if (geoInclusionSignature(broader) === geoInclusionSignature(narrower)) {
    return false;
  }
  if (broader.worldwide) return true;
  if (narrower.worldwide) return false;
  for (const c of narrower.allowedCountries) {
    if (!broader.allowedCountries.has(c)) return false;
  }
  for (const r of narrower.allowedRegions) {
    if (!broader.allowedRegions.has(r)) return false;
  }
  for (const o of narrower.allowedOther) {
    if (!broader.allowedOther.has(o)) return false;
  }
  return true;
}

function baseGeoLabels(eff: EffectiveGeoEligibility): string[] {
  return [
    ...(eff.worldwide ? ["Worldwide"] : []),
    ...[...eff.allowedCountries].sort(),
    ...[...eff.allowedRegions].sort(),
    ...[...eff.allowedOther].sort(),
  ];
}

function summarizeGeoObservation(eff: EffectiveGeoEligibility): string {
  const parts = baseGeoLabels(eff);
  const excl = [...eff.excludedCountries].sort();
  if (excl.length > 0) {
    return parts.length === 0
      ? `Except ${excl.join(", ")}`
      : `${parts.join(", ")} (except ${excl.join(", ")})`;
  }
  if (eff.exclusionsConfirmed && parts.length > 0) {
    return `${parts.join(", ")} (no exclusions)`;
  }
  return parts.join(", ") || "unknown";
}

function formatLegacyGeoRestrictions(
  eff: EffectiveGeoEligibility,
  excludedCountries: string[],
  singleLegacyOnlyRaw: string[] | null,
): string[] {
  if (singleLegacyOnlyRaw && excludedCountries.length === 0) {
    return singleLegacyOnlyRaw;
  }
  const baseLabels = baseGeoLabels(eff);
  if (excludedCountries.length === 0) return baseLabels;
  const suffix = excludedCountries.join(", ");
  if (baseLabels.length === 0) return [`Except ${suffix}`];
  if (baseLabels.length === 1) return [`${baseLabels[0]} (except ${suffix})`];
  return [...baseLabels, `Except ${suffix}`];
}

function pushObsEvidence(
  target: ReconciledGeoResult["extraEvidence"],
  obsList: readonly GeoObservation[],
  status: FieldState | ((obs: GeoObservation) => FieldState),
): void {
  for (const obs of obsList) {
    target.push({
      recordIndex: obs.recordIndex,
      field: "geoRestrictions",
      excerpt: summarizeGeoObservation(obs.effective),
      status: typeof status === "function" ? status(obs) : status,
    });
  }
}

function conflictAllResult(
  observations: readonly GeoObservation[],
): ReconciledGeoResult {
  const extraEvidence: ReconciledGeoResult["extraEvidence"] = [];
  pushObsEvidence(extraEvidence, observations, "conflicting");
  return { geoRestrictions: null, state: "conflicting", extraEvidence };
}

function buildGeoObservation(
  record: JobOpportunity,
  recordIndex: number,
  state: "confirmed" | "inferred",
  effective: EffectiveGeoEligibility,
): GeoObservation {
  const hadStructured = hasMeaningfulGeoEligibility(record.geoEligibility);
  const hasInclusion =
    effective.worldwide ||
    effective.allowedCountries.size > 0 ||
    effective.allowedRegions.size > 0 ||
    effective.allowedOther.size > 0;
  const exclusionsState =
    effective.excludedCountries.size > 0
      ? "present"
      : effective.exclusionsConfirmed
        ? "confirmed-none"
        : "unspecified";
  const wordings = [
    ...(record.geoEligibility?.originalWording ?? []),
    ...(record.geoEligibility?.originalWording?.length
      ? []
      : (record.geoRestrictions ?? [])),
  ];
  return {
    recordIndex,
    state,
    effective,
    hasInclusion,
    inclusionKey: geoInclusionSignature(effective),
    exclusionsState,
    exclusionKey: JSON.stringify([...effective.excludedCountries].sort()),
    wordings,
    hadStructured,
    rawLegacy: record.geoRestrictions,
  };
}

function collectGeoObservations(records: readonly JobOpportunity[]): {
  observations: GeoObservation[];
  anyConflicting: boolean;
  anyStructured: boolean;
} {
  const observations: GeoObservation[] = [];
  let anyConflicting = false;
  let anyStructured = false;

  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const state = effectiveGeoFieldState(record);
    if (state === "conflicting") {
      anyConflicting = true;
      continue;
    }
    if (state === "unknown") continue;
    const effective = resolveEffectiveGeoEligibility(record);
    if (!effective) continue;
    const obs = buildGeoObservation(record, i, state, effective);
    if (obs.hadStructured) anyStructured = true;
    observations.push(obs);
  }
  return { observations, anyConflicting, anyStructured };
}

function reconcileInclusion(
  observations: readonly GeoObservation[],
  extraEvidence: ReconciledGeoResult["extraEvidence"],
): {
  resolved: EffectiveGeoEligibility;
  state: "confirmed" | "inferred";
  contested: boolean;
} | null {
  const withInclusion = observations.filter((o) => o.hasInclusion);
  const empty: EffectiveGeoEligibility = {
    worldwide: false,
    allowedCountries: new Set(),
    allowedRegions: new Set(),
    allowedOther: new Set(),
    excludedCountries: new Set(),
    exclusionsConfirmed: false,
  };
  const fallbackState = observations.some((o) => o.state === "confirmed")
    ? "confirmed"
    : "inferred";
  if (withInclusion.length === 0) {
    return { resolved: empty, state: fallbackState, contested: false };
  }
  if (new Set(withInclusion.map((o) => o.inclusionKey)).size === 1) {
    const state = withInclusion.some((o) => o.state === "confirmed")
      ? "confirmed"
      : "inferred";
    return { resolved: withInclusion[0]!.effective, state, contested: false };
  }
  const confirmed = withInclusion.filter((o) => o.state === "confirmed");
  const inferred = withInclusion.filter((o) => o.state === "inferred");
  if (
    new Set(confirmed.map((o) => o.inclusionKey)).size !== 1 ||
    inferred.length === 0
  ) {
    return null;
  }
  const target = confirmed[0]!.effective;
  const disagreeing = inferred.filter(
    (o) => o.inclusionKey !== confirmed[0]!.inclusionKey,
  );
  if (!disagreeing.every((o) => scopeIsStrictlyBroader(o.effective, target))) {
    return null;
  }
  pushObsEvidence(extraEvidence, disagreeing, "conflicting");
  pushObsEvidence(extraEvidence, confirmed, "confirmed");
  return { resolved: target, state: "inferred", contested: true };
}

function reconcileExclusions(
  observations: readonly GeoObservation[],
  inclusionState: "confirmed" | "inferred",
  extraEvidence: ReconciledGeoResult["extraEvidence"],
): {
  excludedCountries: string[];
  exclusionsConfirmed: boolean;
  finalState: "confirmed" | "inferred";
} | null {
  const present = observations.filter((o) => o.exclusionsState === "present");
  const confirmedNone = observations.filter(
    (o) => o.exclusionsState === "confirmed-none",
  );
  if (present.length === 0) {
    const hasConfirmedNone = confirmedNone.some((o) => o.state === "confirmed");
    return {
      excludedCountries: [],
      exclusionsConfirmed:
        confirmedNone.length > 0 &&
        (hasConfirmedNone || inclusionState === "inferred"),
      finalState: inclusionState,
    };
  }
  if (confirmedNone.length > 0) {
    const confirmedPresent = present.filter((o) => o.state === "confirmed");
    if (
      confirmedNone.some((o) => o.state === "confirmed") ||
      new Set(confirmedPresent.map((o) => o.exclusionKey)).size !== 1
    ) {
      return null;
    }
    pushObsEvidence(extraEvidence, confirmedNone, "conflicting");
    pushObsEvidence(extraEvidence, confirmedPresent, "confirmed");
    return {
      excludedCountries: [
        ...confirmedPresent[0]!.effective.excludedCountries,
      ].sort(),
      exclusionsConfirmed: false,
      finalState: "inferred",
    };
  }
  if (new Set(present.map((o) => o.exclusionKey)).size > 1) return null;
  const hasConfirmed = present.some((o) => o.state === "confirmed");
  if (!hasConfirmed) {
    pushObsEvidence(extraEvidence, observations, (o) => o.state);
  }
  return {
    excludedCountries: [...present[0]!.effective.excludedCountries].sort(),
    exclusionsConfirmed: false,
    finalState: hasConfirmed ? inclusionState : "inferred",
  };
}

function buildReconciledGeoOutput(params: {
  observations: readonly GeoObservation[];
  recordsLength: number;
  anyStructured: boolean;
  inclusion: NonNullable<ReturnType<typeof reconcileInclusion>>;
  exclusions: NonNullable<ReturnType<typeof reconcileExclusions>>;
  extraEvidence: ReconciledGeoResult["extraEvidence"];
}): ReconciledGeoResult {
  const { observations, anyStructured, inclusion, exclusions } = params;
  const allWordings = [
    ...new Set(
      observations
        .flatMap((o) => o.wordings)
        .map((w) => w.trim())
        .filter(Boolean),
    ),
  ]
    .sort()
    .slice(0, 20);
  const singleLegacyRaw =
    params.recordsLength === 1 &&
    !anyStructured &&
    !inclusion.contested &&
    exclusions.excludedCountries.length === 0 &&
    observations[0]?.rawLegacy?.length
      ? observations[0].rawLegacy
      : null;
  const geoRestrictions = formatLegacyGeoRestrictions(
    inclusion.resolved,
    exclusions.excludedCountries,
    singleLegacyRaw,
  );
  const shouldEmit =
    anyStructured ||
    exclusions.excludedCountries.length > 0 ||
    exclusions.exclusionsConfirmed;
  const geoEligibility: GeoEligibility | undefined = shouldEmit
    ? {
        worldwide: inclusion.resolved.worldwide,
        allowedCountries: [...inclusion.resolved.allowedCountries].sort(),
        allowedRegions: [...inclusion.resolved.allowedRegions].sort(),
        excludedCountries: exclusions.excludedCountries,
        ...(exclusions.exclusionsConfirmed
          ? { exclusionsConfirmed: true }
          : {}),
        originalWording: allWordings,
      }
    : undefined;
  return {
    geoRestrictions: geoRestrictions.length > 0 ? geoRestrictions : null,
    ...(geoEligibility ? { geoEligibility } : {}),
    state: exclusions.finalState,
    extraEvidence: params.extraEvidence,
  };
}

export function reconcileGeoEligibility(
  records: JobOpportunity[],
): ReconciledGeoResult {
  const { observations, anyConflicting, anyStructured } =
    collectGeoObservations(records);
  if (observations.length === 0) {
    return {
      geoRestrictions: null,
      state: anyConflicting ? "conflicting" : null,
      extraEvidence: [],
    };
  }
  if (anyConflicting) return conflictAllResult(observations);

  const extraEvidence: ReconciledGeoResult["extraEvidence"] = [];
  const inclusion = reconcileInclusion(observations, extraEvidence);
  if (!inclusion) return conflictAllResult(observations);
  const exclusions = reconcileExclusions(
    observations,
    inclusion.state,
    extraEvidence,
  );
  if (!exclusions) return conflictAllResult(observations);

  return buildReconciledGeoOutput({
    observations,
    recordsLength: records.length,
    anyStructured,
    inclusion,
    exclusions,
    extraEvidence,
  });
}
