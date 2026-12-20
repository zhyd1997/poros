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
  resolveApiKey,
  setFieldState,
  type PorosEmploymentType,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  appendSafeOpportunity,
  applyRemoteArrangement,
  applySalaryRange,
  applyUpdatedTimestamp,
  pushCleanEvidence,
  setCleanTextField,
  setUniqueCleanList,
  type EvidenceItem,
} from "./http/mapping.js";

const configSchema = z.strictObject({
  sources: z
    .array(z.string().regex(/^[a-z0-9_-]{1,64}$/i))
    .min(1)
    .optional(),
  sort: z.enum(["relevance", "date_posted", "discovered"]).default("relevance"),
});

const envelopeSchema = z.object({
  jobs: z.array(z.unknown()),
  total: z.int().nonnegative().optional(),
});

const rowSchema = z.object({
  id: z.string().min(1),
  external_id: z.string().nullish(),
  title: z.string(),
  company: z.object({ name: z.string() }).nullish(),
  description: z.string().nullish(),
  summary: z.string().nullish(),
  language: z.string().nullish(),
  listing_url: z.string(),
  apply_url: z.string().nullish(),
  locations: z
    .array(
      z.object({
        location: z.string().nullish(),
        city: z.string().nullish(),
        region: z.string().nullish(),
        country: z.string().nullish(),
      }),
    )
    .nullish(),
  compensation: z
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
  employment_type: z.string().nullish(),
  workplace_type: z.string().nullish(),
  experience_level: z.string().nullish(),
  source: z.string().nullish(),
  created_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  date_posted: z.string().nullish(),
  qualifications: z
    .object({
      must_have: z
        .object({ skills: z.array(z.object({ name: z.string() })).nullish() })
        .nullish(),
    })
    .nullish(),
  is_h1b_sponsor: z.boolean().nullish(),
});

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full-time",
  "part-time": "part-time",
  contract: "contract",
  freelance: "freelance",
};

export const joboCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: [
    "remote",
    "employmentTypes",
    "language",
    "publishedFrom",
    "publishedUntil",
  ],
};

type JoboConfig = z.infer<typeof configSchema>;

function parsePageNum(ctx: ProviderContext): number | null {
  const pageNum = ctx.cursor === null ? 1 : Number(ctx.cursor);
  if (
    !Number.isSafeInteger(ctx.limit) ||
    ctx.limit < 1 ||
    !Number.isSafeInteger(pageNum) ||
    pageNum < 1 ||
    (ctx.cursor !== null && String(pageNum) !== ctx.cursor)
  ) {
    return null;
  }
  return pageNum;
}

function buildJoboBody(
  cfg: JoboConfig,
  query: SearchQuery,
  pageNum: number,
  pageSize: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    queries: [query.text],
    page: pageNum,
    page_size: pageSize,
    sort: cfg.sort,
  };
  if (cfg.sources) body.sources = cfg.sources;
  if (query.filters.remote === true) body.work_models = ["remote"];
  else if (query.filters.remote === false) {
    body.work_models = ["onsite", "hybrid"];
  }
  if (query.filters.employmentTypes?.length) {
    const mapped = query.filters.employmentTypes.map(
      (t) => UPSTREAM_EMPLOYMENT[t],
    );
    if (mapped.every((v): v is string => v !== undefined)) {
      body.employment_types = mapped;
    }
  }
  if (query.filters.language && /^[a-z]{2}$/i.test(query.filters.language)) {
    body.languages = [query.filters.language.toLowerCase()];
  }
  if (query.filters.publishedFrom) {
    body.posted_after = query.filters.publishedFrom;
  }
  if (query.filters.publishedUntil) {
    body.posted_before = query.filters.publishedUntil;
  }
  return body;
}

function applyH1bSponsor(
  job: JobOpportunity,
  isH1bSponsor: boolean | null | undefined,
): void {
  if (isH1bSponsor === true) {
    job.visaSponsorship = true;
    setFieldState(job, "visaSponsorship", "confirmed");
    job.sources[0]!.evidence.push({
      field: "visaSponsorship",
      excerpt: "is_h1b_sponsor=true",
      status: "confirmed",
    });
  } else if (isH1bSponsor === false) {
    // H-1B specifically is false; do not claim zero sponsorship globally outside US.
    job.sources[0]!.evidence.push({
      field: "is_h1b_sponsor",
      excerpt: "false",
      status: "confirmed",
    });
  }
}

function mapJoboRow(raw: unknown, retrievedAt: string): JobOpportunity | null {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return null;
  const data = item.data;
  const url = publicUrl(data.listing_url);
  const title = cleanText(data.title);
  if (!url || !title) return null;

  const evidence: EvidenceItem[] = [];
  pushCleanEvidence(evidence, "indexed_at", data.created_at);
  pushCleanEvidence(evidence, "upstream_source", data.source);
  const job = opportunity(title, {
    provider: "jobo",
    postingId: data.id,
    url: url.href,
    retrievedAt,
    evidence,
  });
  const applyUrl = data.apply_url ? publicUrl(data.apply_url) : null;
  if (applyUrl) job.applicationUrl = applyUrl.href;
  setCleanTextField(job, "company", data.company?.name);
  const locCandidates = (data.locations ?? []).map(
    (loc) =>
      loc.location ??
      [loc.city, loc.region, loc.country].filter(Boolean).join(", "),
  );
  setUniqueCleanList(job, "locations", locCandidates);
  applyRemoteArrangement(job, data.workplace_type);
  const emp = normalizeEmploymentType(data.employment_type);
  if (emp) {
    job.employmentTypes = [emp];
    setFieldState(job, "employmentTypes", "confirmed");
  }
  setCleanTextField(job, "seniority", data.experience_level);
  setCleanTextField(job, "language", data.language);
  if (data.compensation) {
    applySalaryRange(job, {
      min: data.compensation.min ?? null,
      max: data.compensation.max ?? null,
      currency: data.compensation.currency ?? null,
      periodRaw: data.compensation.period,
    });
  }
  setUniqueCleanList(
    job,
    "requiredSkills",
    (data.qualifications?.must_have?.skills ?? []).map((s) => s.name),
  );
  applyH1bSponsor(job, data.is_h1b_sponsor);
  applyNormalizedPublishedAt(job, data.date_posted, "confirmed");
  applyUpdatedTimestamp(job, data.updated_at);
  const desc = plainText(data.description ?? data.summary ?? "");
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: desc,
    locationText: job.locations?.[0],
  });
  return job;
}

async function runJoboSearch(
  cfg: JoboConfig,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  const pageNum = parsePageNum(ctx);
  if (pageNum === null) return fail(page, "jobo", "invalid-request");
  if (ctx.signal.aborted) return fail(page, "jobo", "cancelled");
  const key = await resolveApiKey(deps, ["JOBO_API_KEY"]);
  if (!key) return fail(page, "jobo", "unauthorized");

  const pageSize = Math.min(ctx.limit, 100);
  const payload = await requestJson({
    provider: "jobo",
    url: "https://connect.jobo.world/api/jobs/search",
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": key },
      body: JSON.stringify(buildJoboBody(cfg, query, pageNum, pageSize)),
    },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "jobo", "invalid-response");

  const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
  for (const raw of parsed.data.jobs) {
    const job = mapJoboRow(raw, retrievedAt);
    if (!job) {
      fail(page, "jobo", "invalid-response");
      continue;
    }
    if (appendSafeOpportunity(page, "jobo", job, key, ctx.limit)) break;
  }
  const total = parsed.data.total;
  const hasMore =
    parsed.data.jobs.length >= pageSize &&
    pageNum * pageSize < 100_000 &&
    (total === undefined || pageNum * pageSize < total);
  page.nextCursor = hasMore ? String(pageNum + 1) : null;
  return page;
}

export function createJoboProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) throw new TypeError("Invalid Jobo configuration");
  return {
    id: "jobo",
    capabilities: structuredClone(joboCapabilities),
    searchPage: (query, ctx) =>
      runJoboSearch(parsedConfig.data, query, ctx, deps),
  };
}
