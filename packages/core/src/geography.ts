import { z } from "zod";
import { text } from "./request.js";
import type { FieldState, JobOpportunity } from "./result.js";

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

  const result: EffectiveGeoEligibility = {
    worldwide: job.geoEligibility?.worldwide ?? false,
    allowedCountries: new Set<string>(),
    allowedRegions: new Set<string>(),
    allowedOther: new Set<string>(),
    excludedCountries: new Set<string>(),
    exclusionsConfirmed: job.geoEligibility?.exclusionsConfirmed === true,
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
    if (
      !result.exclusionsConfirmed &&
      result.excludedCountries.size === 0 &&
      job.geoEligibility.originalWording.some((w) =>
        EXPLICIT_NO_EXCLUSIONS_PATTERN.test(w),
      )
    ) {
      result.exclusionsConfirmed = true;
    }
  }

  for (const raw of job.geoRestrictions ?? []) {
    const cleaned = normalizeText(raw);
    if (!cleaned) continue;
    if (EXPLICIT_NO_EXCLUSIONS_PATTERN.test(cleaned)) {
      result.exclusionsConfirmed = true;
    }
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
      .replace(EXPLICIT_NO_EXCLUSIONS_PATTERN, "")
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

  const hasPositiveScope =
    effective.worldwide ||
    effective.allowedCountries.size > 0 ||
    effective.allowedRegions.size > 0 ||
    effective.allowedOther.size > 0;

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
      if (!hasPositiveScope && effective.excludedCountries.size > 0) {
        // Exclusion-only claim neither proves nor disproves non-excluded countries.
        sawUncertain = true;
        continue;
      }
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

interface GeoObservation {
  recordIndex: number;
  state: "confirmed" | "inferred";
  effective: EffectiveGeoEligibility;
  hasInclusion: boolean;
  inclusionKey: string;
  exclusionsState: "present" | "confirmed-none" | "unspecified";
  exclusionKey: string;
  wordings: string[];
  hadStructured: boolean;
  rawLegacy: string[] | null;
}

export interface ReconciledGeoResult {
  geoRestrictions: string[] | null;
  geoEligibility?: GeoEligibility;
  state: FieldState | null;
  extraEvidence: {
    recordIndex: number;
    field: string;
    excerpt: string;
    status: FieldState;
  }[];
}

function geoInclusionSignature(eff: EffectiveGeoEligibility): string {
  return JSON.stringify({
    worldwide: eff.worldwide,
    allowedCountries: [...eff.allowedCountries].sort(),
    allowedRegions: [...eff.allowedRegions].sort(),
    allowedOther: [...eff.allowedOther].sort(),
  });
}

function scopeIsStrictlyBroader(
  broader: EffectiveGeoEligibility,
  narrower: EffectiveGeoEligibility,
): boolean {
  if (geoInclusionSignature(broader) === geoInclusionSignature(narrower))
    return false;
  if (broader.worldwide) return true;
  if (narrower.worldwide) return false;
  for (const c of narrower.allowedCountries) {
    if (!broader.allowedCountries.has(c)) return false;
  }
  for (const r of narrower.allowedRegions) {
    if (!broader.allowedRegions.has(r)) return false;
  }
  for (const o of narrower.allowedOther) {
    if (!broader.allowedOther.has(o)) return false;
  }
  return true;
}

function summarizeGeoObservation(eff: EffectiveGeoEligibility): string {
  const parts: string[] = [];
  if (eff.worldwide) parts.push("Worldwide");
  for (const c of [...eff.allowedCountries].sort()) parts.push(c);
  for (const r of [...eff.allowedRegions].sort()) parts.push(r);
  for (const o of [...eff.allowedOther].sort()) parts.push(o);
  const excl = [...eff.excludedCountries].sort();
  if (excl.length > 0) {
    if (parts.length === 0) return `Except ${excl.join(", ")}`;
    if (parts.length === 1) return `${parts[0]} (except ${excl.join(", ")})`;
    return `${parts.join(", ")} (except ${excl.join(", ")})`;
  }
  if (eff.exclusionsConfirmed && parts.length > 0) {
    return `${parts.join(", ")} (no exclusions)`;
  }
  return parts.join(", ") || "unknown";
}

function formatLegacyGeoRestrictions(
  eff: EffectiveGeoEligibility,
  excludedCountries: string[],
  singleLegacyOnlyRaw: string[] | null,
): string[] {
  if (singleLegacyOnlyRaw && excludedCountries.length === 0) {
    return singleLegacyOnlyRaw;
  }
  const baseLabels: string[] = [];
  if (eff.worldwide) baseLabels.push("Worldwide");
  for (const c of [...eff.allowedCountries].sort()) baseLabels.push(c);
  for (const r of [...eff.allowedRegions].sort()) baseLabels.push(r);
  for (const o of [...eff.allowedOther].sort()) baseLabels.push(o);

  if (excludedCountries.length > 0) {
    if (baseLabels.length === 0) {
      return [`Except ${excludedCountries.join(", ")}`];
    }
    if (baseLabels.length === 1) {
      return [`${baseLabels[0]} (except ${excludedCountries.join(", ")})`];
    }
    return [...baseLabels, `Except ${excludedCountries.join(", ")}`];
  }
  return baseLabels;
}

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
  const observations: GeoObservation[] = [];
  let anyConflicting = false;
  let anyStructured = false;

  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    const state = effectiveGeoFieldState(record);
    if (state === "conflicting") {
      anyConflicting = true;
      continue;
    }
    if (state === "unknown") continue;
    const effective = resolveEffectiveGeoEligibility(record);
    if (!effective) continue;

    const hadStructured = hasMeaningfulGeoEligibility(record.geoEligibility);
    if (hadStructured) anyStructured = true;
    const hasInclusion =
      effective.worldwide ||
      effective.allowedCountries.size > 0 ||
      effective.allowedRegions.size > 0 ||
      effective.allowedOther.size > 0;
    const exclusionsState =
      effective.excludedCountries.size > 0
        ? "present"
        : effective.exclusionsConfirmed
          ? "confirmed-none"
          : "unspecified";
    const wordings = [
      ...(record.geoEligibility?.originalWording ?? []),
      ...(record.geoEligibility?.originalWording?.length
        ? []
        : (record.geoRestrictions ?? [])),
    ];

    observations.push({
      recordIndex: i,
      state,
      effective,
      hasInclusion,
      inclusionKey: geoInclusionSignature(effective),
      exclusionsState,
      exclusionKey: JSON.stringify([...effective.excludedCountries].sort()),
      wordings,
      hadStructured,
      rawLegacy: record.geoRestrictions,
    });
  }

  if (observations.length === 0) {
    return {
      geoRestrictions: null,
      state: anyConflicting ? "conflicting" : null,
      extraEvidence: [],
    };
  }

  const conflictAll = (): ReconciledGeoResult => ({
    geoRestrictions: null,
    state: "conflicting",
    extraEvidence: observations.map((obs) => ({
      recordIndex: obs.recordIndex,
      field: "geoRestrictions",
      excerpt: summarizeGeoObservation(obs.effective),
      status: "conflicting",
    })),
  });

  if (anyConflicting) return conflictAll();

  const extraEvidence: ReconciledGeoResult["extraEvidence"] = [];

  // 1. Reconcile positive inclusion scope (worldwide / allowedCountries / allowedRegions / allowedOther).
  const withInclusion = observations.filter((o) => o.hasInclusion);
  let resolvedInclusion: EffectiveGeoEligibility = {
    worldwide: false,
    allowedCountries: new Set<string>(),
    allowedRegions: new Set<string>(),
    allowedOther: new Set<string>(),
    excludedCountries: new Set<string>(),
    exclusionsConfirmed: false,
  };
  let inclusionState: "confirmed" | "inferred" = observations.some(
    (o) => o.state === "confirmed",
  )
    ? "confirmed"
    : "inferred";
  let inclusionContested = false;

  if (withInclusion.length > 0) {
    const uniqueIncKeys = new Set(withInclusion.map((o) => o.inclusionKey));
    if (uniqueIncKeys.size === 1) {
      resolvedInclusion = withInclusion[0]!.effective;
      inclusionState = withInclusion.some((o) => o.state === "confirmed")
        ? "confirmed"
        : "inferred";
    } else {
      const confirmedInc = withInclusion.filter((o) => o.state === "confirmed");
      const inferredInc = withInclusion.filter((o) => o.state === "inferred");
      const confirmedKeys = new Set(confirmedInc.map((o) => o.inclusionKey));
      if (confirmedKeys.size === 1 && inferredInc.length > 0) {
        const confirmedTarget = confirmedInc[0]!.effective;
        const disagreeingInferred = inferredInc.filter(
          (o) => o.inclusionKey !== confirmedInc[0]!.inclusionKey,
        );
        // Only retain confirmed scope when every disagreeing inferred claim is strictly
        // broader (so retaining the confirmed scope cannot silently drop a hiring restriction).
        const allDisagreeingAreBroader = disagreeingInferred.every((o) =>
          scopeIsStrictlyBroader(o.effective, confirmedTarget),
        );
        if (!allDisagreeingAreBroader) {
          return conflictAll();
        }
        resolvedInclusion = confirmedTarget;
        inclusionState = "inferred";
        inclusionContested = true;
        for (const obs of disagreeingInferred) {
          extraEvidence.push({
            recordIndex: obs.recordIndex,
            field: "geoRestrictions",
            excerpt: summarizeGeoObservation(obs.effective),
            status: "conflicting",
          });
        }
        for (const obs of confirmedInc) {
          extraEvidence.push({
            recordIndex: obs.recordIndex,
            field: "geoRestrictions",
            excerpt: summarizeGeoObservation(obs.effective),
            status: "confirmed",
          });
        }
      } else {
        return conflictAll();
      }
    }
  }

  // 2. Reconcile exclusions explicitly (distinguishing unspecified from confirmed-none and present).
  const presentObs = observations.filter(
    (o) => o.exclusionsState === "present",
  );
  const confirmedNoneObs = observations.filter(
    (o) => o.exclusionsState === "confirmed-none",
  );

  let excludedCountries: string[] = [];
  let exclusionsConfirmed = false;
  let finalState: "confirmed" | "inferred" = inclusionState;

  if (presentObs.length === 0) {
    if (confirmedNoneObs.length > 0) {
      const hasConfirmedNone = confirmedNoneObs.some(
        (o) => o.state === "confirmed",
      );
      if (hasConfirmedNone || finalState === "inferred") {
        exclusionsConfirmed = true;
      }
    }
  } else if (confirmedNoneObs.length > 0) {
    // Disagreement between explicitly confirmed no-exclusions and explicit exclusions.
    const confirmedSaysNone = confirmedNoneObs.some(
      (o) => o.state === "confirmed",
    );
    const confirmedPresent = presentObs.filter((o) => o.state === "confirmed");
    const confirmedPresentKeys = new Set(
      confirmedPresent.map((o) => o.exclusionKey),
    );
    if (confirmedSaysNone || confirmedPresentKeys.size !== 1) {
      return conflictAll();
    }
    // Confirmed exclusion vs inferred no-exclusions: keep confirmed exclusion, downgrade to inferred.
    excludedCountries = [
      ...confirmedPresent[0]!.effective.excludedCountries,
    ].sort();
    finalState = "inferred";
    for (const obs of confirmedNoneObs) {
      extraEvidence.push({
        recordIndex: obs.recordIndex,
        field: "geoRestrictions",
        excerpt: summarizeGeoObservation(obs.effective),
        status: "conflicting",
      });
    }
    for (const obs of confirmedPresent) {
      extraEvidence.push({
        recordIndex: obs.recordIndex,
        field: "geoRestrictions",
        excerpt: summarizeGeoObservation(obs.effective),
        status: "confirmed",
      });
    }
  } else {
    // Some observations specify exclusions; others have unspecified exclusions (missing info).
    const uniqueExclKeys = new Set(presentObs.map((o) => o.exclusionKey));
    if (uniqueExclKeys.size > 1) {
      // Do not automatically union conflicting exclusions.
      return conflictAll();
    }
    excludedCountries = [...presentObs[0]!.effective.excludedCountries].sort();
    const hasConfirmedExclusion = presentObs.some(
      (o) => o.state === "confirmed",
    );
    if (!hasConfirmedExclusion) {
      // Never promote an inferred exclusion to a confirmed fact.
      finalState = "inferred";
      for (const obs of observations) {
        extraEvidence.push({
          recordIndex: obs.recordIndex,
          field: "geoRestrictions",
          excerpt: summarizeGeoObservation(obs.effective),
          status: obs.state,
        });
      }
    }
  }

  // 3. Build consistent structured geoEligibility and legacy geoRestrictions.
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
    !inclusionContested &&
    excludedCountries.length === 0 &&
    observations[0]?.rawLegacy?.length
      ? observations[0].rawLegacy
      : null;

  const geoRestrictions = formatLegacyGeoRestrictions(
    resolvedInclusion,
    excludedCountries,
    singleLegacyOnlyRaw,
  );

  const shouldEmitStructured =
    anyStructured || excludedCountries.length > 0 || exclusionsConfirmed;
  const geoEligibility: GeoEligibility | undefined = shouldEmitStructured
    ? {
        worldwide: resolvedInclusion.worldwide,
        allowedCountries: [...resolvedInclusion.allowedCountries].sort(),
        allowedRegions: [...resolvedInclusion.allowedRegions].sort(),
        excludedCountries,
        ...(exclusionsConfirmed ? { exclusionsConfirmed: true } : {}),
        originalWording: allWordings,
      }
    : undefined;

  return {
    geoRestrictions: geoRestrictions.length > 0 ? geoRestrictions : null,
    ...(geoEligibility ? { geoEligibility } : {}),
    state: finalState,
    extraEvidence,
  };
}
