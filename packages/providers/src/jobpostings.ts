import type {
  JobOpportunity,
  ProviderCapabilities,
  ProviderContext,
  ProviderSearchResult,
  SearchProvider,
  SearchQuery,
} from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
  cleanText,
  fail,
  newPage,
  normalizeEmploymentType,
  opportunity,
  plainText,
  publicUrl,
  requestJson,
  setFieldState,
  type PorosEmploymentType,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  applyEmploymentType,
  applyRemoteArrangement,
  applySalaryRange,
  applyUpdatedTimestamp,
  collectMappedOpportunities,
  prepareKeyedSearch,
  pushCleanEvidence,
  setCleanTextField,
  setUniqueCleanList,
  type EvidenceItem,
} from "./http/mapping.js";

const configSchema = z.strictObject({
  includeDescription: z.boolean().default(false),
  includeAttributed: z.boolean().default(false),
  source: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/i)
    .optional(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  meta: z.object({
    has_more: z.boolean().optional(),
    next_cursor: z.string().nullish(),
  }),
});

const rowSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  company: z.object({ name: z.string().nullish() }).nullish(),
  location: z
    .object({
      raw: z.string().nullish(),
      city: z.string().nullish(),
      region: z.string().nullish(),
      country: z.string().nullish(),
      remote_scope: z.string().nullish(),
    })
    .nullish(),
  work_arrangement: z.enum(["remote", "hybrid", "onsite"]).nullish(),
  employment_type: z.string().nullish(),
  seniority: z.string().nullish(),
  visa_sponsorship: z.boolean().nullish(),
  skills: z.array(z.string()).nullish(),
  salary: z
    .object({
      min: z.number().nonnegative().nullish(),
      max: z.number().nonnegative().nullish(),
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .nullish(),
      period: z.string().nullish(),
    })
    .nullish(),
  language: z.string().nullish(),
  description: z.string().nullish(),
  description_snippet: z.string().nullish(),
  url: z.string().nullish(),
  apply_url: z.string().nullish(),
  source: z
    .object({
      name: z.string().nullish(),
      board: z.string().nullish(),
      job_id: z.string().nullish(),
    })
    .nullish(),
  attribution: z.string().nullish(),
  license: z.string().nullish(),
  posted_at: z.string().nullish(),
  first_seen_at: z.string().nullish(),
  updated_at: z.string().nullish(),
});

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full_time",
  "part-time": "part_time",
  contract: "contract",
};

export const jobpostingsCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom"],
};

type JobPostingsConfig = z.infer<typeof configSchema>;
type JobPostingsRow = z.infer<typeof rowSchema>;

function buildJobPostingsUrl(
  cfg: JobPostingsConfig,
  query: SearchQuery,
  ctx: ProviderContext,
): string {
  const params = new URLSearchParams();
  params.set("q", query.text);
  params.set("limit", String(Math.min(ctx.limit, 100)));
  params.set("include_description", String(cfg.includeDescription));
  params.set("include_attributed", String(cfg.includeAttributed));
  if (cfg.source) params.set("source", cfg.source);
  if (query.filters.remote !== undefined) {
    params.set("remote", String(query.filters.remote));
  }
  if (query.filters.employmentTypes?.length === 1) {
    const mapped = UPSTREAM_EMPLOYMENT[query.filters.employmentTypes[0]!];
    if (mapped) params.set("employment_type", mapped);
  }
  if (query.filters.publishedFrom) {
    params.set("posted_after", query.filters.publishedFrom);
  }
  if (ctx.cursor !== null) params.set("cursor", ctx.cursor);
  return "https://api.jobpostingsapi.com/v1/jobs/search?" + params.toString();
}

function applyJobPostingsLocation(
  job: JobOpportunity,
  loc: JobPostingsRow["location"],
): void {
  const structured = [loc?.city, loc?.region, loc?.country]
    .filter(Boolean)
    .join(", ");
  setUniqueCleanList(job, "locations", [loc?.raw, structured]);
  if (loc?.remote_scope && cleanText(loc.remote_scope)) {
    const scope = cleanText(loc.remote_scope);
    job.geoRestrictions = [scope];
    setFieldState(job, "geoRestrictions", "confirmed");
    job.sources[0]!.evidence.push({
      field: "geoRestrictions",
      excerpt: scope,
      status: "confirmed",
    });
  }
}

function mapJobPostingsRow(
  raw: unknown,
  retrievedAt: string,
): JobOpportunity | null {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return null;
  const data = item.data;
  const rawPostingUrl = data.url ?? data.apply_url;
  const url = rawPostingUrl ? publicUrl(rawPostingUrl) : null;
  const title = cleanText(data.title);
  if (!url || !title) return null;

  const evidence: EvidenceItem[] = [];
  pushCleanEvidence(evidence, "first_seen_at", data.first_seen_at);
  pushCleanEvidence(evidence, "attribution", data.attribution);
  pushCleanEvidence(evidence, "license", data.license);
  const job = opportunity(title, {
    provider: "jobpostings",
    postingId: data.id,
    url: url.href,
    retrievedAt,
    evidence,
  });
  const applyUrl = data.apply_url ? publicUrl(data.apply_url) : null;
  if (applyUrl) job.applicationUrl = applyUrl.href;
  setCleanTextField(job, "company", data.company?.name);
  applyJobPostingsLocation(job, data.location);
  applyRemoteArrangement(job, data.work_arrangement);
  applyEmploymentType(job, data.employment_type, normalizeEmploymentType);
  setCleanTextField(job, "seniority", data.seniority);
  if (typeof data.visa_sponsorship === "boolean") {
    job.visaSponsorship = data.visa_sponsorship;
    setFieldState(job, "visaSponsorship", "confirmed");
  }
  setUniqueCleanList(job, "requiredSkills", data.skills ?? []);
  if (data.salary) {
    applySalaryRange(job, {
      min: data.salary.min ?? null,
      max: data.salary.max ?? null,
      currency: data.salary.currency ?? null,
      periodRaw: data.salary.period,
    });
  }
  setCleanTextField(job, "language", data.language);
  applyNormalizedPublishedAt(job, data.posted_at, "confirmed");
  applyUpdatedTimestamp(job, data.updated_at);
  const desc = plainText(data.description ?? data.description_snippet ?? "");
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: desc,
    locationText: data.location?.raw,
  });
  return job;
}

async function runJobPostingsSearch(
  cfg: JobPostingsConfig,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  const key = await prepareKeyedSearch(
    "jobpostings",
    ["JOBPOSTINGS_API_KEY"],
    ctx,
    deps,
    page,
  );
  if (!key) return page;
  const payload = await requestJson({
    provider: "jobpostings",
    url: buildJobPostingsUrl(cfg, query, ctx),
    init: { method: "GET", headers: { "x-api-key": key } },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "jobpostings", "invalid-response");

  const hasMore = parsed.data.meta.has_more ?? false;
  const nextCursor = parsed.data.meta.next_cursor ?? null;
  if (hasMore && !nextCursor?.trim()) {
    fail(page, "jobpostings", "invalid-response");
  }
  const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
  collectMappedOpportunities({
    rows: parsed.data.data,
    mapRow: (raw) => mapJobPostingsRow(raw, retrievedAt),
    provider: "jobpostings",
    secret: key,
    limit: ctx.limit,
    page,
  });
  page.nextCursor = hasMore && nextCursor?.trim() ? nextCursor : null;
  return page;
}

export function createJobPostingsProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new TypeError("Invalid JobPostings configuration");
  }
  return {
    id: "jobpostings",
    capabilities: structuredClone(jobpostingsCapabilities),
    searchPage: (query, ctx) =>
      runJobPostingsSearch(parsedConfig.data, query, ctx, deps),
  };
}
