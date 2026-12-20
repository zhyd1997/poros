import type { JobOpportunity } from "../result.js";
import {
  isWorldwideToken,
  normalizeCountryCode,
  normalizeGeoText,
  normalizeRegionCode,
} from "./aliases.js";
import { hasMeaningfulGeoEligibility } from "./schema.js";

const EXPLICIT_NO_EXCLUSIONS_PATTERN =
  /\b(?:no\s+(?:country\s+)?(?:restrictions?|exclusions?)|without\s+(?:any\s+)?(?:country\s+)?(?:restrictions?|exclusions?)|all\s+countries\s+(?:welcome|eligible))\b/i;

export interface EffectiveGeoEligibility {
  worldwide: boolean;
  allowedCountries: Set<string>;
  allowedRegions: Set<string>;
  allowedOther: Set<string>;
  excludedCountries: Set<string>;
  exclusionsConfirmed: boolean;
}

function emptyEligibility(
  geo: JobOpportunity["geoEligibility"],
): EffectiveGeoEligibility {
  return {
    worldwide: geo?.worldwide ?? false,
    allowedCountries: new Set<string>(),
    allowedRegions: new Set<string>(),
    allowedOther: new Set<string>(),
    excludedCountries: new Set<string>(),
    exclusionsConfirmed: geo?.exclusionsConfirmed === true,
  };
}

function applyStructuredEligibility(
  result: EffectiveGeoEligibility,
  geo: NonNullable<JobOpportunity["geoEligibility"]>,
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

function applyLegacyToken(
  result: EffectiveGeoEligibility,
  token: string,
): void {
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

function applyLegacyRestriction(
  result: EffectiveGeoEligibility,
  raw: string,
): void {
  const cleaned = normalizeGeoText(raw);
  if (!cleaned) return;
  if (EXPLICIT_NO_EXCLUSIONS_PATTERN.test(cleaned)) {
    result.exclusionsConfirmed = true;
  }
  // Support inline exclusion wording like "Worldwide (except US, CN)" in legacy strings.
  const exceptMatch = /\b(?:except|excluding|not\s+including)\s+([^)]+)/i.exec(
    cleaned,
  );
  if (exceptMatch) {
    for (const part of exceptMatch[1]!.split(/[,/&]|(?:\band\b)/i)) {
      const code = normalizeCountryCode(part);
      if (code) result.excludedCountries.add(code);
    }
  }
  const basePart = cleaned
    .replace(/\(?\b(?:except|excluding|not\s+including)\b[^)]*\)?/gi, "")
    .replace(EXPLICIT_NO_EXCLUSIONS_PATTERN, "")
    .trim();
  const parts = basePart
    .split(/[,/|;()·•]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const token of parts.length ? parts : [basePart]) {
    applyLegacyToken(result, token);
  }
}

/**
 * Derive structured geographic eligibility from `job.geoEligibility` and/or
 * legacy `job.geoRestrictions` strings (preserving backward compatibility).
 */
export function resolveEffectiveGeoEligibility(
  job: Pick<JobOpportunity, "geoRestrictions" | "geoEligibility">,
): EffectiveGeoEligibility | null {
  const hasStructured = hasMeaningfulGeoEligibility(job.geoEligibility);
  const hasLegacy = Boolean(job.geoRestrictions?.length);
  if (!hasStructured && !hasLegacy) return null;

  const result = emptyEligibility(job.geoEligibility);
  if (job.geoEligibility)
    applyStructuredEligibility(result, job.geoEligibility);
  for (const raw of job.geoRestrictions ?? []) {
    applyLegacyRestriction(result, raw);
  }
  return result;
}
