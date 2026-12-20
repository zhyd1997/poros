import type { FieldState, JobOpportunity } from "../result.js";
import {
  REGION_POSSIBLE_COUNTRIES,
  hasMeaningfulGeoEligibility,
  isWorldwideToken,
  normalizeCountryCode,
  normalizeGeoText,
  normalizeRegionCode,
} from "./aliases.js";
import {
  resolveEffectiveGeoEligibility,
  type EffectiveGeoEligibility,
} from "./effective.js";

export type GeoMatchOutcome = "match" | "mismatch" | "uncertain";

function hasPositiveGeoScope(eff: EffectiveGeoEligibility): boolean {
  return (
    eff.worldwide ||
    eff.allowedCountries.size > 0 ||
    eff.allowedRegions.size > 0 ||
    eff.allowedOther.size > 0
  );
}

function matchWantedCountry(
  wantedCountry: string,
  eff: EffectiveGeoEligibility,
  hasPositive: boolean,
): "match" | "uncertain" | "none" {
  if (eff.excludedCountries.has(wantedCountry)) return "none";
  if (eff.allowedCountries.has(wantedCountry) || eff.worldwide) return "match";
  if (!hasPositive && eff.excludedCountries.size > 0) return "uncertain";
  for (const region of eff.allowedRegions) {
    if (REGION_POSSIBLE_COUNTRIES[region]?.has(wantedCountry)) {
      return "uncertain";
    }
  }
  return "none";
}

function matchWantedRegion(
  wantedRegion: string,
  eff: EffectiveGeoEligibility,
  noExclusions: boolean,
): "match" | "uncertain" | "none" {
  if (eff.allowedRegions.has(wantedRegion) || (eff.worldwide && noExclusions)) {
    return "match";
  }
  return eff.worldwide ? "uncertain" : "none";
}

function evaluateSingleWantedTerm(
  norm: string,
  eff: EffectiveGeoEligibility,
  hasPositive: boolean,
): "match" | "uncertain" | "none" {
  const noExclusions = eff.excludedCountries.size === 0;
  if (isWorldwideToken(norm)) {
    if (eff.worldwide && noExclusions) return "match";
    return eff.worldwide ? "uncertain" : "none";
  }
  const wantedCountry = normalizeCountryCode(norm);
  if (wantedCountry) return matchWantedCountry(wantedCountry, eff, hasPositive);
  const wantedRegion = normalizeRegionCode(norm);
  if (wantedRegion) return matchWantedRegion(wantedRegion, eff, noExclusions);
  return eff.allowedOther.has(norm) || (eff.worldwide && noExclusions)
    ? "match"
    : "none";
}

export function evaluateGeoOutcome(
  wantedTerms: string[],
  job: Pick<JobOpportunity, "geoRestrictions" | "geoEligibility">,
): GeoMatchOutcome | null {
  const effective = resolveEffectiveGeoEligibility(job);
  if (!effective) return null;
  const hasPositive = hasPositiveGeoScope(effective);
  let sawUncertain = false;

  for (const rawWanted of wantedTerms) {
    const norm = normalizeGeoText(rawWanted);
    if (!norm) continue;
    const outcome = evaluateSingleWantedTerm(norm, effective, hasPositive);
    if (outcome === "match") return "match";
    if (outcome === "uncertain") sawUncertain = true;
  }
  return sawUncertain ? "uncertain" : "mismatch";
}

export function evaluateGeoEligibilityField(
  wantedTerms: string[],
  job: Pick<JobOpportunity, "geoRestrictions" | "geoEligibility">,
  state: FieldState,
):
  | "confirmed-match"
  | "confirmed-mismatch"
  | "inferred-match"
  | "inferred-mismatch"
  | "unknown"
  | "conflicting" {
  if (state === "conflicting") return "conflicting";
  if (state === "unknown") return "unknown";
  const outcome = evaluateGeoOutcome(wantedTerms, job);
  if (outcome === null || outcome === "uncertain") return "unknown";
  if (outcome === "match") {
    return state === "confirmed" ? "confirmed-match" : "inferred-match";
  }
  return state === "confirmed" ? "confirmed-mismatch" : "inferred-mismatch";
}

export function effectiveGeoFieldState(
  job: Pick<
    JobOpportunity,
    "geoRestrictions" | "geoEligibility" | "fieldStates"
  >,
): FieldState {
  const restState = job.fieldStates?.geoRestrictions;
  const eligState = job.fieldStates?.geoEligibility;
  if (restState === "conflicting" || eligState === "conflicting") {
    return "conflicting";
  }
  if (
    eligState === "unknown" ||
    (restState === "unknown" && eligState === undefined)
  ) {
    return "unknown";
  }
  const hasGeo =
    Boolean(job.geoRestrictions?.length) ||
    hasMeaningfulGeoEligibility(job.geoEligibility);
  if (!hasGeo) return "unknown";
  if (restState === "inferred" || eligState === "inferred") return "inferred";
  return restState ?? eligState ?? "confirmed";
}
