import { z } from "zod";
import { text } from "../request.js";

export const geoEligibilitySchema = z.strictObject({
  worldwide: z.boolean().default(false),
  allowedCountries: z.array(text.max(64)).max(50).default([]),
  allowedRegions: z.array(text.max(64)).max(25).default([]),
  excludedCountries: z.array(text.max(64)).max(50).default([]),
  exclusionsConfirmed: z.boolean().optional(),
  originalWording: z.array(text.max(200)).max(20).default([]),
});
export type GeoEligibility = z.infer<typeof geoEligibilitySchema>;

export function hasMeaningfulGeoEligibility(
  geo: GeoEligibility | undefined,
): boolean {
  return (
    geo !== undefined &&
    (geo.worldwide ||
      geo.allowedCountries.length > 0 ||
      geo.allowedRegions.length > 0 ||
      geo.excludedCountries.length > 0 ||
      geo.exclusionsConfirmed === true)
  );
}

export const normalizeGeoText = (raw: string) =>
  raw.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Conservative jurisdiction normalization: maps equivalent names for the same
 * jurisdiction without collapsing distinct territories (HK/TW/MO vs CN, UK vs EU).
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

export const REGION_POSSIBLE_COUNTRIES: Record<string, ReadonlySet<string>> = {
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
  return COUNTRY_ALIASES[normalizeGeoText(raw)] ?? null;
}

export function normalizeRegionCode(raw: string): string | null {
  return REGION_ALIASES[normalizeGeoText(raw)] ?? null;
}

export function isWorldwideToken(raw: string): boolean {
  return WORLDWIDE_TOKENS.has(normalizeGeoText(raw));
}

export function canonicalGeoToken(raw: string): string {
  const norm = normalizeGeoText(raw);
  return (
    COUNTRY_ALIASES[norm] ?? REGION_ALIASES[norm] ?? CITY_ALIASES[norm] ?? norm
  );
}

export function splitGeoSegments(raw: string): string[] {
  const full = normalizeGeoText(raw);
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
