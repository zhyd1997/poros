import type { JobOpportunity } from "../result.js";
import { effectiveGeoFieldState } from "./evaluate.js";
import {
  resolveEffectiveGeoEligibility,
  type EffectiveGeoEligibility,
} from "./resolve.js";
import { hasMeaningfulGeoEligibility, type GeoEligibility } from "./schema.js";
import type { FieldState } from "../result.js";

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

export interface GeoObservation {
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

export function geoInclusionSignature(eff: EffectiveGeoEligibility): string {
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
  if (geoInclusionSignature(broader) === geoInclusionSignature(narrower))
    return false;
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

function summarizeGeoObservation(eff: EffectiveGeoEligibility): string {
  const parts: string[] = [];
  if (eff.worldwide) parts.push("Worldwide");
  for (const c of [...eff.allowedCountries].sort()) parts.push(c);
  for (const r of [...eff.allowedRegions].sort()) parts.push(r);
  for (const o of [...eff.allowedOther].sort()) parts.push(o);
  const excl = [...eff.excludedCountries].sort();
  if (excl.length > 0) {
    if (parts.length === 0) return `Except ${excl.join(", ")}`;
    if (parts.length === 1) return `${parts[0]} (except ${excl.join(", ")})`;
    return `${parts.join(", ")} (except ${excl.join(", ")})`;
  }
  if (eff.exclusionsConfirmed && parts.length > 0) {
    return `${parts.join(", ")} (no exclusions)`;
  }
  return parts.join(", ") || "unknown";
}

export function formatLegacyGeoRestrictions(
  eff: EffectiveGeoEligibility,
  excludedCountries: string[],
  singleLegacyOnlyRaw: string[] | null,
): string[] {
  if (singleLegacyOnlyRaw && excludedCountries.length === 0) {
    return singleLegacyOnlyRaw;
  }
  const baseLabels: string[] = [];
  if (eff.worldwide) baseLabels.push("Worldwide");
  for (const c of [...eff.allowedCountries].sort()) baseLabels.push(c);
  for (const r of [...eff.allowedRegions].sort()) baseLabels.push(r);
  for (const o of [...eff.allowedOther].sort()) baseLabels.push(o);

  if (excludedCountries.length > 0) {
    if (baseLabels.length === 0) {
      return [`Except ${excludedCountries.join(", ")}`];
    }
    if (baseLabels.length === 1) {
      return [`${baseLabels[0]} (except ${excludedCountries.join(", ")})`];
    }
    return [...baseLabels, `Except ${excludedCountries.join(", ")}`];
  }
  return baseLabels;
}

export function collectGeoObservations(records: JobOpportunity[]): {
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

    const hadStructured = hasMeaningfulGeoEligibility(record.geoEligibility);
    if (hadStructured) anyStructured = true;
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

    observations.push({
      recordIndex: i,
      state,
      effective,
      hasInclusion,
      inclusionKey: geoInclusionSignature(effective),
      exclusionsState,
      exclusionKey: JSON.stringify([...effective.excludedCountries].sort()),
      wordings,
      hadStructured,
      rawLegacy: record.geoRestrictions,
    });
  }

  return { observations, anyConflicting, anyStructured };
}

export function conflictAll(
  observations: GeoObservation[],
): ReconciledGeoResult {
  return {
    geoRestrictions: null,
    state: "conflicting",
    extraEvidence: observations.map((obs) => ({
      recordIndex: obs.recordIndex,
      field: "geoRestrictions",
      excerpt: summarizeGeoObservation(obs.effective),
      status: "conflicting",
    })),
  };
}

function emptyInclusion(): EffectiveGeoEligibility {
  return {
    worldwide: false,
    allowedCountries: new Set<string>(),
    allowedRegions: new Set<string>(),
    allowedOther: new Set<string>(),
    excludedCountries: new Set<string>(),
    exclusionsConfirmed: false,
  };
}

export function reconcileInclusionScope(
  observations: GeoObservation[],
  extraEvidence: ReconciledGeoResult["extraEvidence"],
): {
  resolvedInclusion: EffectiveGeoEligibility;
  inclusionState: "confirmed" | "inferred";
  inclusionContested: boolean;
} | null {
  const withInclusion = observations.filter((o) => o.hasInclusion);
  let resolvedInclusion = emptyInclusion();
  let inclusionState: "confirmed" | "inferred" = observations.some(
    (o) => o.state === "confirmed",
  )
    ? "confirmed"
    : "inferred";
  let inclusionContested = false;

  if (withInclusion.length === 0) {
    return { resolvedInclusion, inclusionState, inclusionContested };
  }

  const uniqueIncKeys = new Set(withInclusion.map((o) => o.inclusionKey));
  if (uniqueIncKeys.size === 1) {
    return {
      resolvedInclusion: withInclusion[0]!.effective,
      inclusionState: withInclusion.some((o) => o.state === "confirmed")
        ? "confirmed"
        : "inferred",
      inclusionContested: false,
    };
  }

  const confirmedInc = withInclusion.filter((o) => o.state === "confirmed");
  const inferredInc = withInclusion.filter((o) => o.state === "inferred");
  const confirmedKeys = new Set(confirmedInc.map((o) => o.inclusionKey));
  if (confirmedKeys.size !== 1 || inferredInc.length === 0) return null;

  const confirmedTarget = confirmedInc[0]!.effective;
  const disagreeingInferred = inferredInc.filter(
    (o) => o.inclusionKey !== confirmedInc[0]!.inclusionKey,
  );
  // Only retain confirmed scope when every disagreeing inferred claim is strictly
  // broader (so retaining the confirmed scope cannot silently drop a hiring restriction).
  const allDisagreeingAreBroader = disagreeingInferred.every((o) =>
    scopeIsStrictlyBroader(o.effective, confirmedTarget),
  );
  if (!allDisagreeingAreBroader) return null;

  resolvedInclusion = confirmedTarget;
  inclusionState = "inferred";
  inclusionContested = true;
  for (const obs of disagreeingInferred) {
    extraEvidence.push({
      recordIndex: obs.recordIndex,
      field: "geoRestrictions",
      excerpt: summarizeGeoObservation(obs.effective),
      status: "conflicting",
    });
  }
  for (const obs of confirmedInc) {
    extraEvidence.push({
      recordIndex: obs.recordIndex,
      field: "geoRestrictions",
      excerpt: summarizeGeoObservation(obs.effective),
      status: "confirmed",
    });
  }
  return { resolvedInclusion, inclusionState, inclusionContested };
}

export function reconcileExclusionScope(
  observations: GeoObservation[],
  inclusionState: "confirmed" | "inferred",
  extraEvidence: ReconciledGeoResult["extraEvidence"],
): {
  excludedCountries: string[];
  exclusionsConfirmed: boolean;
  finalState: "confirmed" | "inferred";
} | null {
  const presentObs = observations.filter(
    (o) => o.exclusionsState === "present",
  );
  const confirmedNoneObs = observations.filter(
    (o) => o.exclusionsState === "confirmed-none",
  );

  let excludedCountries: string[] = [];
  let exclusionsConfirmed = false;
  let finalState: "confirmed" | "inferred" = inclusionState;

  if (presentObs.length === 0) {
    if (confirmedNoneObs.length > 0) {
      const hasConfirmedNone = confirmedNoneObs.some(
        (o) => o.state === "confirmed",
      );
      if (hasConfirmedNone || finalState === "inferred") {
        exclusionsConfirmed = true;
      }
    }
    return { excludedCountries, exclusionsConfirmed, finalState };
  }

  if (confirmedNoneObs.length > 0) {
    // Disagreement between explicitly confirmed no-exclusions and explicit exclusions.
    const confirmedSaysNone = confirmedNoneObs.some(
      (o) => o.state === "confirmed",
    );
    const confirmedPresent = presentObs.filter((o) => o.state === "confirmed");
    const confirmedPresentKeys = new Set(
      confirmedPresent.map((o) => o.exclusionKey),
    );
    if (confirmedSaysNone || confirmedPresentKeys.size !== 1) return null;
    // Confirmed exclusion vs inferred no-exclusions: keep confirmed exclusion, downgrade to inferred.
    excludedCountries = [
      ...confirmedPresent[0]!.effective.excludedCountries,
    ].sort();
    finalState = "inferred";
    for (const obs of confirmedNoneObs) {
      extraEvidence.push({
        recordIndex: obs.recordIndex,
        field: "geoRestrictions",
        excerpt: summarizeGeoObservation(obs.effective),
        status: "conflicting",
      });
    }
    for (const obs of confirmedPresent) {
      extraEvidence.push({
        recordIndex: obs.recordIndex,
        field: "geoRestrictions",
        excerpt: summarizeGeoObservation(obs.effective),
        status: "confirmed",
      });
    }
    return { excludedCountries, exclusionsConfirmed, finalState };
  }

  // Some observations specify exclusions; others have unspecified exclusions (missing info).
  const uniqueExclKeys = new Set(presentObs.map((o) => o.exclusionKey));
  if (uniqueExclKeys.size > 1) {
    // Do not automatically union conflicting exclusions.
    return null;
  }
  excludedCountries = [...presentObs[0]!.effective.excludedCountries].sort();
  const hasConfirmedExclusion = presentObs.some((o) => o.state === "confirmed");
  if (!hasConfirmedExclusion) {
    // Never promote an inferred exclusion to a confirmed fact.
    finalState = "inferred";
    for (const obs of observations) {
      extraEvidence.push({
        recordIndex: obs.recordIndex,
        field: "geoRestrictions",
        excerpt: summarizeGeoObservation(obs.effective),
        status: obs.state,
      });
    }
  }
  return { excludedCountries, exclusionsConfirmed, finalState };
}
