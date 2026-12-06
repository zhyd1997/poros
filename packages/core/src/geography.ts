import { z } from "zod";
import { text } from "./request.js";
import type { FieldState, JobOpportunity } from "./result.js";

export const geoEligibilitySchema = z.strictObject({
  worldwide: z.boolean().default(false),
  allowedCountries: z.array(text.max(64)).max(50).default([]),
  allowedRegions: z.array(text.max(64)).max(25).default([]),
  excludedCountries: z.array(text.max(64)).max(50).default([]),
  originalWording: z.array(text.max(200)).max(20).default([]),
});
export type GeoEligibility = z.infer<typeof geoEligibilitySchema>;

const normalizeText = (raw: string) =>
  raw.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Conservative jurisdiction normalization.
 * Maps equivalent names for the SAME legal/geographic jurisdiction to a canonical
 * code while NEVER collapsing distinct territories (e.g. HK, TW, MO remain
 * distinct from CN; UK remains distinct from EU).
 */
const COUNTRY_ALIASES: Record<string, string> = {
  cn: "CN",
  china: "CN",
  "mainland china": "CN",
  prc: "CN",
  "people's republic of china": "CN",
  中国: "CN",
  中国大陆: "CN",
  大陆: "CN",
  内地: "CN",

  hk: "HK",
  "hong kong": "HK",
  "hong kong sar": "HK",
  香港: "HK",

  tw: "TW",
  taiwan: "TW",
  台湾: "TW",

  mo: "MO",
  macau: "MO",
  macao: "MO",
  澳门: "MO",

  us: "US",
  usa: "US",
  "u.s.": "US",
  "u.s.a.": "US",
  "united states": "US",
  "united states of america": "US",
  美国: "US",

  uk: "UK",
  "u.k.": "UK",
  gb: "UK",
  "great britain": "UK",
  "united kingdom": "UK",
  英国: "UK",

  ca: "CA",
  canada: "CA",
  加拿大: "CA",

  de: "DE",
  germany: "DE",
  deutschland: "DE",
  德国: "DE",

  fr: "FR",
  france: "FR",
  法国: "FR",

  nl: "NL",
  netherlands: "NL",
  "the netherlands": "NL",
  荷兰: "NL",

  es: "ES",
  spain: "ES",
  西班牙: "ES",

  it: "IT",
  italy: "IT",
  意大利: "IT",

  pl: "PL",
  poland: "PL",
  波兰: "PL",

  se: "SE",
  sweden: "SE",
  瑞典: "SE",

  ie: "IE",
  ireland: "IE",
  爱尔兰: "IE",

  ch: "CH",
  switzerland: "CH",
  瑞士: "CH",

  sg: "SG",
  singapore: "SG",
  新加坡: "SG",

  jp: "JP",
  japan: "JP",
  日本: "JP",

  kr: "KR",
  "south korea": "KR",
  korea: "KR",
  韩国: "KR",

  au: "AU",
  australia: "AU",
  澳大利亚: "AU",

  nz: "NZ",
  "new zealand": "NZ",
  新西兰: "NZ",

  in: "IN",
  india: "IN",
  印度: "IN",

  br: "BR",
  brazil: "BR",
  巴西: "BR",

  mx: "MX",
  mexico: "MX",
  墨西哥: "MX",

  ru: "RU",
  russia: "RU",
  俄罗斯: "RU",

  by: "BY",
  belarus: "BY",
};

const REGION_ALIASES: Record<string, string> = {
  eu: "EU",
  "european union": "EU",
  europe: "EUROPE",
  欧洲: "EUROPE",
  emea: "EMEA",
  apac: "APAC",
  "asia-pacific": "APAC",
  "asia pacific": "APAC",
  亚太: "APAC",
  latam: "LATAM",
  "latin america": "LATAM",
  "north america": "NORTH_AMERICA",
  namer: "NORTH_AMERICA",
  北美: "NORTH_AMERICA",
  americas: "AMERICAS",
};

const WORLDWIDE_TOKENS = new Set([
  "worldwide",
  "global",
  "anywhere",
  "globally",
  "全球",
  "不限地点",
  "全球远程",
]);

/**
 * Broad regional membership sets used ONLY to recognize uncertain regional
 * eligibility (e.g. APAC neither proves nor disproves CN eligibility).
 * Never used to confirm country eligibility from a broad region.
 */
const REGION_POSSIBLE_COUNTRIES: Record<string, ReadonlySet<string>> = {
  APAC: new Set(["CN", "HK", "TW", "MO", "SG", "JP", "KR", "AU", "NZ", "IN"]),
  EU: new Set(["DE", "FR", "NL", "ES", "IT", "PL", "SE", "IE"]),
  EUROPE: new Set(["DE", "FR", "NL", "ES", "IT", "PL", "SE", "IE", "UK", "CH"]),
  EMEA: new Set(["DE", "FR", "NL", "ES", "IT", "PL", "SE", "IE", "UK", "CH"]),
  NORTH_AMERICA: new Set(["US", "CA", "MX"]),
  LATAM: new Set(["BR", "MX"]),
  AMERICAS: new Set(["US", "CA", "MX", "BR"]),
};

const CITY_ALIASES: Record<string, string> = {
  nyc: "new york",
  "new york city": "new york",
  sf: "san francisco",
  "san francisco bay area": "san francisco",
  la: "los angeles",
};

export function normalizeCountryCode(raw: string): string | null {
  return COUNTRY_ALIASES[normalizeText(raw)] ?? null;
}

export function normalizeRegionCode(raw: string): string | null {
  return REGION_ALIASES[normalizeText(raw)] ?? null;
}

export function isWorldwideToken(raw: string): boolean {
  return WORLDWIDE_TOKENS.has(normalizeText(raw));
}

export function canonicalGeoToken(raw: string): string {
  const norm = normalizeText(raw);
  return (
    COUNTRY_ALIASES[norm] ?? REGION_ALIASES[norm] ?? CITY_ALIASES[norm] ?? norm
  );
}

export function splitGeoSegments(raw: string): string[] {
  const full = normalizeText(raw);
  const parts = full
    .split(/[,/|;()·•-]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const out: string[] = [];
  for (const part of [full, ...parts]) {
    out.push(part);
    const canon = canonicalGeoToken(part);
    if (canon !== part) out.push(canon);
    const lowerCanon = canon.toLowerCase();
    if (lowerCanon !== part && lowerCanon !== canon) out.push(lowerCanon);
  }
  return [...new Set(out)];
}

export interface EffectiveGeoEligibility {
  worldwide: boolean;
  allowedCountries: Set<string>;
  allowedRegions: Set<string>;
  allowedOther: Set<string>;
  excludedCountries: Set<string>;
}

/**
 * Derive structured geographic eligibility from `job.geoEligibility` and/or
 * legacy `job.geoRestrictions` strings (preserving backward compatibility).
 */
export function resolveEffectiveGeoEligibility(
  job: Pick<JobOpportunity, "geoRestrictions" | "geoEligibility">,
): EffectiveGeoEligibility | null {
  const hasStructured =
    job.geoEligibility !== undefined &&
    (job.geoEligibility.worldwide ||
      job.geoEligibility.allowedCountries.length > 0 ||
      job.geoEligibility.allowedRegions.length > 0 ||
      job.geoEligibility.excludedCountries.length > 0);
  const hasLegacy = Boolean(job.geoRestrictions?.length);
  if (!hasStructured && !hasLegacy) return null;

  const result: EffectiveGeoEligibility = {
    worldwide: job.geoEligibility?.worldwide ?? false,
    allowedCountries: new Set<string>(),
    allowedRegions: new Set<string>(),
    allowedOther: new Set<string>(),
    excludedCountries: new Set<string>(),
  };

  if (job.geoEligibility) {
    for (const c of job.geoEligibility.allowedCountries) {
      const code = normalizeCountryCode(c);
      if (code) result.allowedCountries.add(code);
      else result.allowedOther.add(normalizeText(c));
    }
    for (const r of job.geoEligibility.allowedRegions) {
      const code = normalizeRegionCode(r);
      if (code) result.allowedRegions.add(code);
      else result.allowedOther.add(normalizeText(r));
    }
    for (const ex of job.geoEligibility.excludedCountries) {
      const code = normalizeCountryCode(ex);
      if (code) result.excludedCountries.add(code);
    }
  }

  for (const raw of job.geoRestrictions ?? []) {
    const cleaned = normalizeText(raw);
    if (!cleaned) continue;
    // Support inline exclusion wording like "Worldwide (except US, CN)" in legacy strings.
    const exceptMatch =
      /\b(?:except|excluding|not\s+including)\s+([^)]+)/i.exec(cleaned);
    if (exceptMatch) {
      for (const part of exceptMatch[1]!.split(/[,/&]|(?:\band\b)/i)) {
        const code = normalizeCountryCode(part);
        if (code) result.excludedCountries.add(code);
      }
    }
    const basePart = cleaned
      .replace(/\(?\b(?:except|excluding|not\s+including)\b[^)]*\)?/gi, "")
      .trim();
    const parts = basePart
      .split(/[,/|;()·•]+/)
      .map((p) => p.trim())
      .filter(Boolean);
    for (const token of parts.length ? parts : [basePart]) {
      if (!token) continue;
      if (isWorldwideToken(token)) {
        result.worldwide = true;
        continue;
      }
      const country = normalizeCountryCode(token);
      if (country) {
        result.allowedCountries.add(country);
        continue;
      }
      const region = normalizeRegionCode(token);
      if (region) {
        result.allowedRegions.add(region);
        continue;
      }
      result.allowedOther.add(token);
    }
  }

  return result;
}

export type GeoMatchOutcome = "match" | "mismatch" | "uncertain";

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

  let sawUncertain = false;

  for (const rawWanted of wantedTerms) {
    const norm = normalizeText(rawWanted);
    if (!norm) continue;

    if (isWorldwideToken(norm)) {
      if (effective.worldwide && effective.excludedCountries.size === 0)
        return "match";
      if (effective.worldwide) sawUncertain = true;
      continue;
    }

    const wantedCountry = normalizeCountryCode(norm);
    if (wantedCountry) {
      if (effective.excludedCountries.has(wantedCountry)) {
        // Explicitly excluded for this country.
        continue;
      }
      if (effective.allowedCountries.has(wantedCountry)) return "match";
      if (effective.worldwide) return "match";
      for (const region of effective.allowedRegions) {
        if (REGION_POSSIBLE_COUNTRIES[region]?.has(wantedCountry)) {
          sawUncertain = true;
        }
      }
      continue;
    }

    const wantedRegion = normalizeRegionCode(norm);
    if (wantedRegion) {
      if (effective.allowedRegions.has(wantedRegion)) return "match";
      if (effective.worldwide && effective.excludedCountries.size === 0)
        return "match";
      if (effective.worldwide) sawUncertain = true;
      continue;
    }

    if (effective.allowedOther.has(norm)) return "match";
    if (effective.worldwide && effective.excludedCountries.size === 0)
      return "match";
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
