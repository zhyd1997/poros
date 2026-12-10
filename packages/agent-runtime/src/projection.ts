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

function projectToCompactItem(
  item: RankedOpportunity,
): CompactRankedOpportunity {
  const { job } = item;
  const salary: CompactSalary | undefined = job.salary
    ? {
        ...(job.salary.min !== null ? { min: job.salary.min } : {}),
        ...(job.salary.max !== null ? { max: job.salary.max } : {}),
        ...(job.salary.currency !== null
          ? { currency: job.salary.currency }
          : {}),
        ...(job.salary.period !== null ? { period: job.salary.period } : {}),
      }
    : undefined;
  const hasSalary = salary && Object.keys(salary).length > 0;

  const geoEligibility: CompactGeoEligibility | undefined = job.geoEligibility
    ? {
        ...(job.geoEligibility.worldwide ? { worldwide: true } : {}),
        ...(job.geoEligibility.allowedCountries.length > 0
          ? { allowedCountries: job.geoEligibility.allowedCountries }
          : {}),
        ...(job.geoEligibility.excludedCountries.length > 0
          ? { excludedCountries: job.geoEligibility.excludedCountries }
          : {}),
        ...(job.geoEligibility.allowedRegions.length > 0
          ? { allowedRegions: job.geoEligibility.allowedRegions }
          : {}),
        ...(job.geoEligibility.exclusionsConfirmed !== undefined
          ? { exclusionsConfirmed: job.geoEligibility.exclusionsConfirmed }
          : {}),
      }
    : undefined;
  const hasGeoEligibility =
    geoEligibility && Object.keys(geoEligibility).length > 0;

  const { kept: relevantFieldStates, conflicts } = compactFieldStates(
    job.fieldStates,
  );

  // Deduplicate source provenance entries by (provider, url, postingId)
  const seenSources = new Set<string>();
  const compactSources: CompactJobSource[] = [];
  for (const source of job.sources) {
    const key = `${source.provider}|${source.url}|${source.postingId ?? ""}`;
    if (seenSources.has(key)) continue;
    seenSources.add(key);
    compactSources.push({
      provider: source.provider,
      url: source.url,
      ...(source.postingId ? { postingId: source.postingId } : {}),
    });
    if (compactSources.length >= COMPACT_MAX_SOURCES) break;
  }

  const compactJob: CompactJobOpportunity = {
    id: computeOpportunityId(job),
    title: job.title,
    company: job.company,
    locations: job.locations,
    remoteEligible: job.remoteEligible,
    employmentTypes: job.employmentTypes,
    ...(job.seniority ? { seniority: job.seniority } : {}),
    ...(job.language ? { language: job.language } : {}),
    ...(hasSalary ? { salary } : {}),
    publishedAt: job.publishedAt,
    ...(job.publishedWindow ? { publishedWindow: job.publishedWindow } : {}),
    ...(job.listingAvailability
      ? { listingAvailability: job.listingAvailability }
      : {}),
    ...(job.geoRestrictions && job.geoRestrictions.length > 0
      ? { geoRestrictions: job.geoRestrictions }
      : {}),
    ...(hasGeoEligibility ? { geoEligibility } : {}),
    ...(job.visaSponsorship !== null
      ? { visaSponsorship: job.visaSponsorship }
      : {}),
    ...(job.timezones && job.timezones.length > 0
      ? { timezones: job.timezones }
      : {}),
    ...(job.workingHourOverlap && job.workingHourOverlap.length > 0
      ? { workingHourOverlap: job.workingHourOverlap }
      : {}),
    applicationUrl: job.applicationUrl,
    sources: compactSources,
    ...(relevantFieldStates ? { fieldStates: relevantFieldStates } : {}),
  };

  return {
    job: compactJob,
    score: item.score,
    matchStatus: item.matchStatus,
    ...(item.temporalStatus ? { temporalStatus: item.temporalStatus } : {}),
    ...(item.uncertainFields && item.uncertainFields.length > 0
      ? { uncertainFields: item.uncertainFields }
      : {}),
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
