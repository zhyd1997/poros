import type { JobOpportunity } from "../result.js";
import {
  collectGeoObservations,
  conflictAll,
  formatLegacyGeoRestrictions,
  reconcileExclusionScope,
  reconcileInclusionScope,
  type ReconciledGeoResult,
} from "./reconcile-helpers.js";
import type { GeoEligibility } from "./schema.js";

export type { ReconciledGeoResult };

/**
 * Reconcile structured `geoEligibility` and legacy `geoRestrictions` across
 * deduplicated records deterministically without depending on record order.
 * - Preserves inclusion and exclusion evidence.
 * - Distinguishes missing exclusion info from explicitly confirmed no-exclusions.
 * - Never promotes inferred geographic claims or exclusions to confirmed facts.
 * - Never automatically unions allowed countries or conflicting exclusions.
 */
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
  if (anyConflicting) return conflictAll(observations);

  const extraEvidence: ReconciledGeoResult["extraEvidence"] = [];
  const inclusion = reconcileInclusionScope(observations, extraEvidence);
  if (!inclusion) return conflictAll(observations);
  const exclusions = reconcileExclusionScope(
    observations,
    inclusion.inclusionState,
    extraEvidence,
  );
  if (!exclusions) return conflictAll(observations);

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

  const singleLegacyOnlyRaw =
    records.length === 1 &&
    !anyStructured &&
    !inclusion.inclusionContested &&
    exclusions.excludedCountries.length === 0 &&
    observations[0]?.rawLegacy?.length
      ? observations[0].rawLegacy
      : null;

  const geoRestrictions = formatLegacyGeoRestrictions(
    inclusion.resolvedInclusion,
    exclusions.excludedCountries,
    singleLegacyOnlyRaw,
  );

  const shouldEmitStructured =
    anyStructured ||
    exclusions.excludedCountries.length > 0 ||
    exclusions.exclusionsConfirmed;
  const geoEligibility: GeoEligibility | undefined = shouldEmitStructured
    ? {
        worldwide: inclusion.resolvedInclusion.worldwide,
        allowedCountries: [
          ...inclusion.resolvedInclusion.allowedCountries,
        ].sort(),
        allowedRegions: [...inclusion.resolvedInclusion.allowedRegions].sort(),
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
    extraEvidence,
  };
}
