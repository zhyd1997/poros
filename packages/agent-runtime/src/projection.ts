import {
  employmentType,
  fieldStateSchema,
  listingAvailabilitySchema,
  publicationWindowSchema,
  temporalStatusSchema,
  type FieldState,
  type JobOpportunity,
  type RankedOpportunity,
  type SearchResult,
} from "@workspace/core";
import { z } from "zod";

export const responseProjectionSchema = z.enum(["compact", "standard", "full"]);
export type ResponseProjection = z.infer<typeof responseProjectionSchema>;

export const RECOMMENDED_RESPONSE_BYTE_BUDGETS = [
  8_192, 16_384, 32_768, 65_536,
] as const;

export const compactJobSourceSchema = z.strictObject({
  provider: z.string().min(1),
  url: z.string().url(),
  postingId: z.string().min(1).optional(),
});
export type CompactJobSource = z.infer<typeof compactJobSourceSchema>;

export const compactSalarySchema = z.strictObject({
  min: z.number().nonnegative().optional(),
  max: z.number().nonnegative().optional(),
  currency: z.string().min(1).optional(),
  period: z.enum(["year", "month", "week", "day", "hour"]).optional(),
});
export type CompactSalary = z.infer<typeof compactSalarySchema>;

export const compactGeoEligibilitySchema = z.strictObject({
  worldwide: z.boolean().optional(),
  allowedCountries: z.array(z.string().min(1)).optional(),
  excludedCountries: z.array(z.string().min(1)).optional(),
  allowedRegions: z.array(z.string().min(1)).optional(),
  exclusionsConfirmed: z.boolean().optional(),
});
export type CompactGeoEligibility = z.infer<typeof compactGeoEligibilitySchema>;

export const compactJobOpportunitySchema = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  company: z.string().nullable(),
  locations: z.array(z.string().min(1)).nullable(),
  remoteEligible: z.boolean().nullable(),
  employmentTypes: z.array(employmentType).nullable(),
  seniority: z.string().min(1).optional(),
  language: z.string().min(1).optional(),
  salary: compactSalarySchema.optional(),
  publishedAt: z.string().nullable(),
  publishedWindow: publicationWindowSchema.optional(),
  listingAvailability: listingAvailabilitySchema.optional(),
  geoRestrictions: z.array(z.string().min(1)).optional(),
  geoEligibility: compactGeoEligibilitySchema.optional(),
  visaSponsorship: z.boolean().optional(),
  timezones: z.array(z.string().min(1)).optional(),
  workingHourOverlap: z.array(z.string().min(1)).optional(),
  applicationUrl: z.string().url().nullable(),
  sources: z.array(compactJobSourceSchema).min(1),
  fieldStates: z.record(z.string(), fieldStateSchema).optional(),
});
export type CompactJobOpportunity = z.infer<typeof compactJobOpportunitySchema>;

export const compactRankedOpportunitySchema = z.strictObject({
  job: compactJobOpportunitySchema,
  score: z.number(),
  matchStatus: z.enum(["confirmed", "uncertain"]),
  temporalStatus: temporalStatusSchema.optional(),
  uncertainFields: z.array(z.string().min(1)).optional(),
  conflicts: z.array(z.string().min(1)).optional(),
});
export type CompactRankedOpportunity = z.infer<
  typeof compactRankedOpportunitySchema
>;

export type ProjectedRankedOpportunity =
  | RankedOpportunity
  | CompactRankedOpportunity;

export interface ProjectedSearchResult extends Omit<
  SearchResult,
  "opportunities" | "metadata"
> {
  opportunities: ProjectedRankedOpportunity[];
  metadata: SearchResult["metadata"] & {
    projection?: ResponseProjection;
  };
}

export function isCompactRankedOpportunity(
  item: ProjectedRankedOpportunity,
): item is CompactRankedOpportunity {
  return "id" in item.job;
}

const STANDARD_EXCERPT_MAX_CHARS = 320;
const STANDARD_MAX_EVIDENCE_PER_SOURCE = 4;
const STANDARD_EVIDENCE_EXCERPT_MAX_CHARS = 160;
const COMPACT_MAX_SOURCES = 6;

const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "ref",
  "gh_src",
  "lever-source",
]);

function canonicalizeUrlForId(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase();
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.hostname}${pathname}${parsed.search}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

/**
 * Pure, runtime-portable 64-bit FNV-1a hex digest so stable opportunity IDs
 * work identically across Node.js and Cloudflare Workers with zero Node crypto.
 */
function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = new TextEncoder().encode(input);
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Compute a stable, deterministic opportunity identifier suitable for
 * cross-batch deduplication by external agents.
 */
export function computeOpportunityId(job: JobOpportunity): string {
  const primaryUrl = job.applicationUrl ?? job.sources[0]?.url ?? "";
  const canonicalUrl = primaryUrl ? canonicalizeUrlForId(primaryUrl) : "";
  if (canonicalUrl) {
    return `opp_${fnv1a64Hex(canonicalUrl)}`;
  }
  const sourceKey = [...job.sources]
    .map((s) => `${s.provider}:${s.postingId ?? s.url}`)
    .sort()
    .join("|");
  return `opp_${fnv1a64Hex(sourceKey || `${job.title}|${job.company ?? ""}`)}`;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function compactFieldStates(
  states: Readonly<Record<string, FieldState>> | undefined,
): {
  kept?: Record<string, FieldState>;
  conflicts?: string[];
} {
  if (!states) return {};
  const kept: Record<string, FieldState> = {};
  const conflicts: string[] = [];
  for (const [key, state] of Object.entries(states)) {
    if (state === "conflicting") {
      conflicts.push(key);
    }
    // Preserve temporal verification status plus any non-confirmed/uncertain/conflicting state.
    if (key === "publishedAt" || state !== "confirmed") {
      kept[key] = state;
    }
  }
  return {
    ...(Object.keys(kept).length > 0 ? { kept } : {}),
    ...(conflicts.length > 0 ? { conflicts: conflicts.sort() } : {}),
  };
}

function compactSalary(
  raw: JobOpportunity["salary"],
): CompactSalary | undefined {
  if (!raw) return undefined;
  const salary: CompactSalary = {
    ...(raw.min !== null ? { min: raw.min } : {}),
    ...(raw.max !== null ? { max: raw.max } : {}),
    ...(raw.currency !== null ? { currency: raw.currency } : {}),
    ...(raw.period !== null ? { period: raw.period } : {}),
  };
  return Object.keys(salary).length > 0 ? salary : undefined;
}

function compactGeoEligibility(
  raw: JobOpportunity["geoEligibility"],
): CompactGeoEligibility | undefined {
  if (!raw) return undefined;
  const geo: CompactGeoEligibility = {
    ...(raw.worldwide ? { worldwide: true } : {}),
    ...(raw.allowedCountries.length > 0
      ? { allowedCountries: raw.allowedCountries }
      : {}),
    ...(raw.excludedCountries.length > 0
      ? { excludedCountries: raw.excludedCountries }
      : {}),
    ...(raw.allowedRegions.length > 0
      ? { allowedRegions: raw.allowedRegions }
      : {}),
    ...(raw.exclusionsConfirmed !== undefined
      ? { exclusionsConfirmed: raw.exclusionsConfirmed }
      : {}),
  };
  return Object.keys(geo).length > 0 ? geo : undefined;
}

function dedupeCompactSources(
  sources: JobOpportunity["sources"],
): CompactJobSource[] {
  const seen = new Set<string>();
  const out: CompactJobSource[] = [];
  for (const s of sources) {
    const key = `${s.provider}|${s.url}|${s.postingId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      provider: s.provider,
      url: s.url,
      ...(s.postingId ? { postingId: s.postingId } : {}),
    });
    if (out.length >= COMPACT_MAX_SOURCES) break;
  }
  return out;
}

function optionalListField<K extends string, T>(
  key: K,
  list: T[] | null | undefined,
): Partial<Record<K, T[]>> {
  return list && list.length > 0 ? ({ [key]: list } as Record<K, T[]>) : {};
}

function buildCompactJob(
  job: JobOpportunity,
  fieldStates: Record<string, FieldState> | undefined,
): CompactJobOpportunity {
  const salary = compactSalary(job.salary);
  const geoEligibility = compactGeoEligibility(job.geoEligibility);
  return {
    id: computeOpportunityId(job),
    title: job.title,
    company: job.company,
    locations: job.locations,
    remoteEligible: job.remoteEligible,
    employmentTypes: job.employmentTypes,
    publishedAt: job.publishedAt,
    applicationUrl: job.applicationUrl,
    sources: dedupeCompactSources(job.sources),
    ...(job.seniority ? { seniority: job.seniority } : {}),
    ...(job.language ? { language: job.language } : {}),
    ...(salary ? { salary } : {}),
    ...(job.publishedWindow ? { publishedWindow: job.publishedWindow } : {}),
    ...(job.listingAvailability
      ? { listingAvailability: job.listingAvailability }
      : {}),
    ...optionalListField("geoRestrictions", job.geoRestrictions),
    ...(geoEligibility ? { geoEligibility } : {}),
    ...(job.visaSponsorship !== null
      ? { visaSponsorship: job.visaSponsorship }
      : {}),
    ...optionalListField("timezones", job.timezones),
    ...optionalListField("workingHourOverlap", job.workingHourOverlap),
    ...(fieldStates ? { fieldStates } : {}),
  };
}

function projectToCompactItem(
  item: RankedOpportunity,
): CompactRankedOpportunity {
  const { kept: relevantFieldStates, conflicts } = compactFieldStates(
    item.job.fieldStates,
  );
  return {
    job: buildCompactJob(item.job, relevantFieldStates),
    score: item.score,
    matchStatus: item.matchStatus,
    ...(item.temporalStatus ? { temporalStatus: item.temporalStatus } : {}),
    ...optionalListField("uncertainFields", item.uncertainFields),
    ...(conflicts ? { conflicts } : {}),
  };
}

function projectToStandardItem(item: RankedOpportunity): RankedOpportunity {
  const { job } = item;
  return {
    ...item,
    job: {
      ...job,
      // Additive stable identity for agent cross-batch dedup (compact already sets id).
      id: computeOpportunityId(job),
      excerpt:
        job.excerpt !== null
          ? truncateText(job.excerpt, STANDARD_EXCERPT_MAX_CHARS)
          : null,
      sources: job.sources.map((source) => ({
        ...source,
        evidence: source.evidence
          .slice(0, STANDARD_MAX_EVIDENCE_PER_SOURCE)
          .map((ev) => ({
            ...ev,
            excerpt: truncateText(
              ev.excerpt,
              STANDARD_EVIDENCE_EXCERPT_MAX_CHARS,
            ),
          })),
      })),
    },
  };
}

function attachStableOpportunityId(item: RankedOpportunity): RankedOpportunity {
  if (item.job.id && item.job.id.trim()) return item;
  return {
    ...item,
    job: {
      ...item.job,
      id: computeOpportunityId(item.job),
    },
  };
}

/**
 * Project a Core `SearchResult` according to the requested response projection.
 *
 * - When `projection` is omitted, returns `result` unmodified for 100%
 *   backward compatibility with existing callers.
 * - `"full"` preserves the full Core opportunity shape and records
 *   `metadata.projection = "full"` when explicitly requested.
 * - `"standard"` retains the full `RankedOpportunity` schema while bounding
 *   `excerpt` and `sources[].evidence`.
 * - `"compact"` emits concise agent-friendly opportunities preserving all hard
 *   eligibility fields, temporal status/window, provenance, ranking, and
 *   uncertainty/conflict indicators while omitting descriptions, bulky
 *   evidence excerpts, and score breakdowns.
 */
export function projectSearchResult(
  result: SearchResult,
  projection?: ResponseProjection,
): ProjectedSearchResult {
  if (projection === undefined) {
    return result;
  }
  if (projection === "full") {
    return {
      ...result,
      opportunities: result.opportunities.map(attachStableOpportunityId),
      metadata: {
        ...result.metadata,
        projection: "full",
      },
    };
  }
  if (projection === "standard") {
    return {
      ...result,
      opportunities: result.opportunities.map(projectToStandardItem),
      metadata: {
        ...result.metadata,
        projection: "standard",
      },
    };
  }
  return {
    ...result,
    opportunities: result.opportunities.map(projectToCompactItem),
    metadata: {
      ...result.metadata,
      projection: "compact",
    },
  };
}
