import type { JobOpportunity } from "../result.js";
import {
  hasMeaningfulGeoEligibility,
  isWorldwideToken,
  normalizeCountryCode,
  normalizeGeoText,
  normalizeRegionCode,
  type GeoEligibility,
} from "./aliases.js";

const EXPLICIT_NO_EXCLUSIONS_PATTERN =
  /\b(?:no\s+(?:country\s+)?(?:restrictions?|exclusions?)|without\s+(?:any\s+)?(?:country\s+)?(?:restrictions?|exclusions?)|all\s+countries\s+(?:welcome|eligible))\b/i;
const INLINE_EXCLUSION_PATTERN =
  /\b(?:except|excluding|not\s+including)\s+([^)]+)/i;
const STRIP_EXCLUSION_PATTERN =
  /\(?\b(?:except|excluding|not\s+including)\b[^)]*\)?/gi;

export interface EffectiveGeoEligibility {
  worldwide: boolean;
  allowedCountries: Set<string>;
  allowedRegions: Set<string>;
  allowedOther: Set<string>;
  excludedCountries: Set<string>;
  exclusionsConfirmed: boolean;
}

function mergeStructuredEligibility(
  geo: GeoEligibility,
  result: EffectiveGeoEligibility,
): void {
  for (const c of geo.allowedCountries) {
    const code = normalizeCountryCode(c);
    if (code) result.allowedCountries.add(code);
    else result.allowedOther.add(normalizeGeoText(c));
  }
  for (const r of geo.allowedRegions) {
    const code = normalizeRegionCode(r);
    if (code) result.allowedRegions.add(code);
    else result.allowedOther.add(normalizeGeoText(r));
  }
  for (const ex of geo.excludedCountries) {
    const code = normalizeCountryCode(ex);
    if (code) result.excludedCountries.add(code);
  }
  if (
    !result.exclusionsConfirmed &&
    result.excludedCountries.size === 0 &&
    geo.originalWording.some((w) => EXPLICIT_NO_EXCLUSIONS_PATTERN.test(w))
  ) {
    result.exclusionsConfirmed = true;
  }
}

function addLegacyToken(token: string, result: EffectiveGeoEligibility): void {
  if (!token) return;
  if (isWorldwideToken(token)) {
    result.worldwide = true;
    return;
  }
  const country = normalizeCountryCode(token);
  if (country) {
    result.allowedCountries.add(country);
    return;
  }
  const region = normalizeRegionCode(token);
  if (region) {
    result.allowedRegions.add(region);
    return;
  }
  result.allowedOther.add(token);
}

function mergeLegacyRestriction(
  raw: string,
  result: EffectiveGeoEligibility,
): void {
  const cleaned = normalizeGeoText(raw);
  if (!cleaned) return;
  if (EXPLICIT_NO_EXCLUSIONS_PATTERN.test(cleaned)) {
    result.exclusionsConfirmed = true;
  }
  const exceptMatch = INLINE_EXCLUSION_PATTERN.exec(cleaned);
  if (exceptMatch) {
    for (const part of exceptMatch[1]!.split(/[,/&]|(?:\band\b)/i)) {
      const code = normalizeCountryCode(part);
      if (code) result.excludedCountries.add(code);
    }
  }
  const basePart = cleaned
    .replace(STRIP_EXCLUSION_PATTERN, "")
    .replace(EXPLICIT_NO_EXCLUSIONS_PATTERN, "")
    .trim();
  const parts = basePart
    .split(/[,/|;()·•]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const token of parts.length ? parts : [basePart]) {
    addLegacyToken(token, result);
  }
}

export function resolveEffectiveGeoEligibility(
  job: Pick<JobOpportunity, "geoRestrictions" | "geoEligibility">,
): EffectiveGeoEligibility | null {
  const hasStructured = hasMeaningfulGeoEligibility(job.geoEligibility);
  const hasLegacy = Boolean(job.geoRestrictions?.length);
  if (!hasStructured && !hasLegacy) return null;

  const result: EffectiveGeoEligibility = {
    worldwide: job.geoEligibility?.worldwide ?? false,
    allowedCountries: new Set<string>(),
    allowedRegions: new Set<string>(),
    allowedOther: new Set<string>(),
    excludedCountries: new Set<string>(),
    exclusionsConfirmed: job.geoEligibility?.exclusionsConfirmed === true,
  };
  if (job.geoEligibility)
    mergeStructuredEligibility(job.geoEligibility, result);
  for (const raw of job.geoRestrictions ?? []) {
    mergeLegacyRestriction(raw, result);
  }
  return result;
}
