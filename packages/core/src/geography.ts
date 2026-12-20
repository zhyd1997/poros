export {
  canonicalGeoToken,
  geoEligibilitySchema,
  hasMeaningfulGeoEligibility,
  isWorldwideToken,
  normalizeCountryCode,
  normalizeRegionCode,
  splitGeoSegments,
  type GeoEligibility,
} from "./geography/aliases.js";
export {
  effectiveGeoFieldState,
  evaluateGeoEligibilityField,
  evaluateGeoOutcome,
  type GeoMatchOutcome,
} from "./geography/evaluation.js";
export {
  reconcileGeoEligibility,
  type ReconciledGeoResult,
} from "./geography/reconciliation.js";
