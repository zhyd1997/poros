export {
  geoEligibilitySchema,
  hasMeaningfulGeoEligibility,
  type GeoEligibility,
} from "./geography/schema.js";
export {
  canonicalGeoToken,
  isWorldwideToken,
  normalizeCountryCode,
  normalizeRegionCode,
  splitGeoSegments,
} from "./geography/aliases.js";
export {
  resolveEffectiveGeoEligibility,
  type EffectiveGeoEligibility,
} from "./geography/resolve.js";
export {
  effectiveGeoFieldState,
  evaluateGeoEligibilityField,
  evaluateGeoOutcome,
  type GeoMatchOutcome,
} from "./geography/evaluate.js";
export { reconcileGeoEligibility } from "./geography/reconcile.js";
export { type ReconciledGeoResult } from "./geography/reconcile-helpers.js";
export { remoteEligibilityMatches } from "./geography/remote.js";
