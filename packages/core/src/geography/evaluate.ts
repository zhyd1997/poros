import type { FieldState, JobOpportunity } from "../result.js";
import {
  isWorldwideToken,
  normalizeCountryCode,
  normalizeGeoText,
  normalizeRegionCode,
  REGION_POSSIBLE_COUNTRIES,
} from "./aliases.js";
import { resolveEffectiveGeoEligibility } from "./resolve.js";
import { hasMeaningfulGeoEligibility } from "./schema.js";

export type GeoMatchOutcome = "match" | "mismatch" | "uncertain";

function evaluateWantedTerm(
  rawWanted: string,
  effective: NonNullable<ReturnType<typeof resolveEffectiveGeoEligibility>>,
  hasPositiveScope: boolean,
): GeoMatchOutcome | "skip" | "uncertain-candidate" {
  const norm = normalizeGeoText(rawWanted);
  if (!norm) return "skip";

  if (isWorldwideToken(norm)) {
    if (effective.worldwide && effective.excludedCountries.size === 0)
      return "match";
    if (effective.worldwide) return "uncertain-candidate";
    return "skip";
  }

  const wantedCountry = normalizeCountryCode(norm);
  if (wantedCountry) {
    if (effective.excludedCountries.has(wantedCountry)) return "skip";
    if (effective.allowedCountries.has(wantedCountry)) return "match";
    if (effective.worldwide) return "match";
    if (!hasPositiveScope && effective.excludedCountries.size > 0) {
      // Exclusion-only claim neither proves nor disproves non-excluded countries.
      return "uncertain-candidate";
    }
    for (const region of effective.allowedRegions) {
      if (REGION_POSSIBLE_COUNTRIES[region]?.has(wantedCountry)) {
        return "uncertain-candidate";
      }
    }
    return "skip";
  }

  const wantedRegion = normalizeRegionCode(norm);
  if (wantedRegion) {
    if (effective.allowedRegions.has(wantedRegion)) return "match";
    if (effective.worldwide && effective.excludedCountries.size === 0)
      return "match";
    if (effective.worldwide) return "uncertain-candidate";
    return "skip";
  }

  if (effective.allowedOther.has(norm)) return "match";
  if (effective.worldwide && effective.excludedCountries.size === 0)
    return "match";
  return "skip";
}

/**
 * Evaluate whether a job's geographic eligibility matches any requested
 * jurisdiction/region.
 * - Explicit exclusions override worldwide eligibility.
 * - Broad regions (e.g. APAC, EU) return `"uncertain"` for member countries
 *   rather than falsely confirming or falsely excluding them.
 * - Distinct territories (e.g. HK/TW vs CN, UK vs EU) never collapse.
 */
export function evaluateGeoOutcome(
  wantedTerms: string[],
  job: Pick<JobOpportunity, "geoRestrictions" | "geoEligibility">,
): GeoMatchOutcome | null {
  const effective = resolveEffectiveGeoEligibility(job);
  if (!effective) return null;

  const hasPositiveScope =
    effective.worldwide ||
    effective.allowedCountries.size > 0 ||
    effective.allowedRegions.size > 0 ||
    effective.allowedOther.size > 0;

  let sawUncertain = false;
  for (const rawWanted of wantedTerms) {
    const outcome = evaluateWantedTerm(rawWanted, effective, hasPositiveScope);
    if (outcome === "match") return "match";
    if (outcome === "uncertain-candidate") sawUncertain = true;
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
  if (restState === "conflicting" || eligState === "conflicting")
    return "conflicting";
  if (
    eligState === "unknown" ||
    (restState === "unknown" && eligState === undefined)
  )
    return "unknown";
  const hasGeo =
    Boolean(job.geoRestrictions?.length) ||
    hasMeaningfulGeoEligibility(job.geoEligibility);
  if (!hasGeo) return "unknown";
  if (restState === "inferred" || eligState === "inferred") return "inferred";
  return restState ?? eligState ?? "confirmed";
}
