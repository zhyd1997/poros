import {
  normalizeCountryCode,
  type GeoEligibility,
  type JobOpportunity,
} from "@workspace/core";
import { setFieldState } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

// Strip employer HQ / office descriptions so company location is not confused
// with applicant geographic eligibility.
const EMPLOYER_LOCATION_MENTION =
  /\b(?:headquartered\s+in|hq\s+(?:is\s+)?in|our\s+headquarters\s+(?:is|are)\s+in|founded\s+in)\s+[A-Za-z\s,]{2,40}/gi;

const WORLDWIDE_PATTERN =
  /\b(?:work\s+from\s+anywhere|remote\s*[,(-]?\s*(?:worldwide|global|anywhere)|(?:worldwide|global)\s+remote)\b|(?:全球远程|不限地点远程)/i;

const EXCLUSION_CLAUSE =
  /\b(?:except|excluding|not\s+including|exclusions?:?)\s+([A-Za-z\u4e00-\u9fff.,\s/&]+?)(?=[.;)\n]|$)/i;

const GEO_COUNTRY_SCOPES: readonly [RegExp, string][] = [
  [
    /\b(?:remote\s*[-–(,:]\s*(?:us|usa|u\.s\.|united\s+states)\b|(?:us|usa|united\s+states)[- ]only\b|us[- ]based\s+remote|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:us|usa|united\s+states)\b)/i,
    "US",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*(?:uk|united\s+kingdom)\b|(?:uk|united\s+kingdom)[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:uk|united\s+kingdom)\b)/i,
    "UK",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*canada\b|canada[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+canada\b)/i,
    "CA",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*(?:mainland\s+china|china)\b|(?:mainland\s+china|china)[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:mainland\s+)?china\b)|(?:仅限中国大陆|中国大陆远程|仅限国内)/i,
    "CN",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*germany\b|germany[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+germany\b)/i,
    "DE",
  ],
  [
    /\b(?:remote\s*[-–(,:]\s*singapore\b|singapore[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+singapore\b)/i,
    "SG",
  ],
];

const GEO_REGION_SCOPES: readonly [RegExp, string][] = [
  [
    /\b(?:remote\s*[-–(,:]\s*(?:eu|europe|european\s+union)\b|(?:eu|europe)[- ]only\b|must\s+(?:reside|be\s+located|be\s+based)\s+in\s+(?:the\s+)?(?:eu|europe)\b)/i,
    "EU",
  ],
  [/\b(?:remote\s*[-–(,:]\s*emea\b|emea[- ]only\b|emea\s+remote)\b/i, "EMEA"],
  [/\b(?:remote\s*[-–(,:]\s*apac\b|apac[- ]only\b|apac\s+remote)\b/i, "APAC"],
  [
    /\b(?:remote\s*[-–(,:]\s*latam\b|latam[- ]only\b|latam\s+remote)\b/i,
    "LATAM",
  ],
];

function collectMatchedScopes(
  sanitized: string,
  rules: readonly [RegExp, string][],
  out: string[],
  legacyLabels: string[],
  snippets: string[],
): void {
  for (const [pattern, code] of rules) {
    const match = pattern.exec(sanitized);
    if (match && !out.includes(code)) {
      out.push(code);
      legacyLabels.push(code);
      snippets.push(match[0]);
    }
  }
}

function collectExcludedCountries(sanitized: string, snippets: string[]) {
  const excluded: string[] = [];
  const exclusion = EXCLUSION_CLAUSE.exec(sanitized);
  if (!exclusion) return excluded;
  const tokens = exclusion[1]!.split(/[,/&、]|(?:\band\b|\bor\b|以及|和)/i);
  for (const token of tokens) {
    const code = normalizeCountryCode(token);
    if (code && !excluded.includes(code)) excluded.push(code);
  }
  if (excluded.length > 0) snippets.push(exclusion[0]);
  return excluded;
}

function formatLegacyGeoLabels(
  legacyLabels: string[],
  excludedCountries: string[],
): string[] {
  if (excludedCountries.length === 0) return legacyLabels;
  const suffix = excludedCountries.join(", ");
  if (legacyLabels.length === 0) return [`Except ${suffix}`];
  if (legacyLabels.length === 1) {
    return [`${legacyLabels[0]} (except ${suffix})`];
  }
  return [...legacyLabels, `Except ${suffix}`];
}

/**
 * Conservatively extract geographic hiring eligibility with explicit inclusion
 * and exclusion semantics.
 */
export function extractGeography(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (job.geoRestrictions !== null || job.geoEligibility !== undefined) return;
  const sanitized = ctx.combined.replace(EMPLOYER_LOCATION_MENTION, " ");
  const legacyLabels: string[] = [];
  const allowedCountries: string[] = [];
  const allowedRegions: string[] = [];
  const snippets: string[] = [];

  const wwMatch = WORLDWIDE_PATTERN.exec(sanitized);
  const worldwide = Boolean(wwMatch);
  if (wwMatch) {
    legacyLabels.push("Worldwide");
    snippets.push(wwMatch[0]);
  }
  collectMatchedScopes(
    sanitized,
    GEO_COUNTRY_SCOPES,
    allowedCountries,
    legacyLabels,
    snippets,
  );
  collectMatchedScopes(
    sanitized,
    GEO_REGION_SCOPES,
    allowedRegions,
    legacyLabels,
    snippets,
  );
  const hasScope =
    worldwide || allowedCountries.length > 0 || allowedRegions.length > 0;
  const excludedCountries = hasScope
    ? collectExcludedCountries(sanitized, snippets)
    : [];
  if (legacyLabels.length === 0 && excludedCountries.length === 0) return;

  job.geoRestrictions = formatLegacyGeoLabels(legacyLabels, excludedCountries);
  const structured: GeoEligibility = {
    worldwide,
    allowedCountries,
    allowedRegions,
    excludedCountries,
    originalWording: snippets.map((s) => s.slice(0, 200)),
  };
  job.geoEligibility = structured;
  setFieldState(job, "geoRestrictions", "inferred");
  addInferredEvidence(job, "geoRestrictions", snippets.join("; "));
}
