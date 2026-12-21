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
  applySalaryRange,
  pushCleanEvidence,
  setCleanTextField,
  setUniqueCleanList,
  type EvidenceItem,
} from "./http/mapping.js";

const configSchema = z.strictObject({
  defaultMaxAgeDays: z.int().min(1).max(365).default(30),
  countryCodes: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .min(1)
    .optional(),
  companyDomains: z
    .array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i))
    .min(1)
    .max(49)
    .optional(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  metadata: z
    .object({
      total_results: z.int().nonnegative().optional(),
      truncated_results: z.int().nonnegative().optional(),
    })
    .optional(),
});

const rowSchema = z.object({
  id: z.union([z.int().positive(), z.string().min(1)]),
  job_title: z.string(),
  company: z.string().nullish(),
  company_object: z.object({ name: z.string().nullish() }).nullish(),
  description: z.string().nullish(),
  location: z.string().nullish(),
  country: z.string().nullish(),
  country_code: z.string().nullish(),
  locations: z
    .array(
      z.object({
        display_name: z.string().nullish(),
        name: z.string().nullish(),
        country_name: z.string().nullish(),
      }),
    )
    .nullish(),
  remote: z.boolean().nullish(),
  hybrid: z.boolean().nullish(),
  employment_statuses: z.array(z.string()).nullish(),
  seniority: z.string().nullish(),
  technology_slugs: z.array(z.string()).nullish(),
  min_salary: z.number().nonnegative().nullish(),
  max_salary: z.number().nonnegative().nullish(),
  salary_currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
  salary_period: z.string().nullish(),
  min_annual_salary_usd: z.number().nonnegative().nullish(),
  max_annual_salary_usd: z.number().nonnegative().nullish(),
  date_posted: z.string().nullish(),
  discovered_at: z.string().nullish(),
  final_url: z.string().nullish(),
  url: z.string().nullish(),
  source_url: z.string().nullish(),
});

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full_time",
  "part-time": "part_time",
  contract: "contract",
};

export const theirstackCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom", "publishedUntil"],
};

type TheirStackConfig = z.infer<typeof configSchema>;
type TheirStackRow = z.infer<typeof rowSchema>;

function parsePageNum(ctx: ProviderContext): number | null {
  const pageNum = ctx.cursor === null ? 0 : Number(ctx.cursor);
  if (
    !Number.isSafeInteger(ctx.limit) ||
    ctx.limit < 1 ||
    !Number.isSafeInteger(pageNum) ||
    pageNum < 0 ||
    (ctx.cursor !== null && String(pageNum) !== ctx.cursor)
  ) {
    return null;
  }
  return pageNum;
}

function buildTheirStackBody(
  cfg: TheirStackConfig,
  query: SearchQuery,
  cleanQuery: string,
  pageNum: number,
  pageLimit: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    job_title_or: [cleanQuery],
    page: pageNum,
    limit: pageLimit,
  };
  if (cfg.countryCodes) body.job_country_code_or = cfg.countryCodes;
  if (cfg.companyDomains) body.company_domain_or = cfg.companyDomains;
  if (query.filters.remote === true) body.workplace_types_or = ["remote"];
  else if (query.filters.remote === false) {
    body.workplace_types_or = ["on_site", "hybrid"];
  }
  if (query.filters.employmentTypes?.length) {
    const mapped = query.filters.employmentTypes.map(
      (t) => UPSTREAM_EMPLOYMENT[t],
    );
    if (mapped.every((v): v is string => v !== undefined)) {
      body.employment_statuses_or = mapped;
    }
  }
  if (query.filters.publishedFrom) {
    body.posted_at_gte = query.filters.publishedFrom.slice(0, 10);
  }
  if (query.filters.publishedUntil) {
    body.posted_at_lte = query.filters.publishedUntil.slice(0, 10);
  }
  if (
    !query.filters.publishedFrom &&
    !query.filters.publishedUntil &&
    !cfg.companyDomains
  ) {
    body.posted_at_max_age_days = cfg.defaultMaxAgeDays;
  }
  return body;
}

function applyTheirStackSalary(job: JobOpportunity, data: TheirStackRow): void {
  if (data.salary_currency) {
    const applied = applySalaryRange(job, {
      min: data.min_salary ?? null,
      max: data.max_salary ?? null,
      currency: data.salary_currency,
      periodRaw: data.salary_period,
    });
    if (applied) return;
  }
  applySalaryRange(job, {
    min: data.min_annual_salary_usd ?? null,
    max: data.max_annual_salary_usd ?? null,
    currency: "USD",
    periodFixed: "year",
  });
}

function applyTheirStackMetadata(
  job: JobOpportunity,
  data: TheirStackRow,
): void {
  const applyUrl = data.final_url ? publicUrl(data.final_url) : null;
  if (applyUrl) job.applicationUrl = applyUrl.href;
  setCleanTextField(job, "company", data.company ?? data.company_object?.name);
  setUniqueCleanList(job, "locations", [
    ...(data.locations ?? []).map((l) => l.display_name ?? l.name),
    data.location,
    data.country,
  ]);
  if (typeof data.remote === "boolean") {
    job.remoteEligible = data.remote;
    setFieldState(job, "remoteEligible", "confirmed");
  }
  const emps = (data.employment_statuses ?? [])
    .map(normalizeEmploymentType)
    .filter((v): v is PorosEmploymentType => v !== null);
  if (emps.length) {
    job.employmentTypes = [...new Set(emps)];
    setFieldState(job, "employmentTypes", "confirmed");
  }
  setCleanTextField(job, "seniority", data.seniority);
  setUniqueCleanList(job, "requiredSkills", data.technology_slugs ?? []);
  applyTheirStackSalary(job, data);
  applyNormalizedPublishedAt(job, data.date_posted, "confirmed");
}

function mapTheirStackRow(
  raw: unknown,
  retrievedAt: string,
): JobOpportunity | null {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return null;
  const data = item.data;
  const primaryRawUrl = data.final_url ?? data.url ?? data.source_url;
  const url = primaryRawUrl ? publicUrl(primaryRawUrl) : null;
  const title = cleanText(data.job_title);
  if (!url || !title) return null;

  const evidence: EvidenceItem[] = [];
  pushCleanEvidence(evidence, "discovered_at", data.discovered_at);
  const job = opportunity(title, {
    provider: "theirstack",
    postingId: String(data.id),
    url: url.href,
    retrievedAt,
    evidence,
  });
  applyTheirStackMetadata(job, data);
  const desc = data.description ? plainText(data.description) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: desc,
    locationText: data.location,
  });
  return job;
}

async function runTheirStackSearch(
  cfg: TheirStackConfig,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  const pageNum = parsePageNum(ctx);
  if (pageNum === null) return fail(page, "theirstack", "invalid-request");
  if (ctx.signal.aborted) return fail(page, "theirstack", "cancelled");
  const key = await resolveApiKey(deps, ["THEIRSTACK_API_KEY"]);
  if (!key) return fail(page, "theirstack", "unauthorized");

  const cleanQuery = cleanText(query.text.replace(/,/g, " "));
  if (!cleanQuery) return fail(page, "theirstack", "invalid-request");
  const pageLimit = Math.min(ctx.limit, 500);
  const payload = await requestJson({
    provider: "theirstack",
    url: "https://api.theirstack.com/v1/jobs/search",
    init: {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
      },
      body: JSON.stringify(
        buildTheirStackBody(cfg, query, cleanQuery, pageNum, pageLimit),
      ),
    },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "theirstack", "invalid-response");

  const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
  for (const raw of parsed.data.data) {
    const job = mapTheirStackRow(raw, retrievedAt);
    if (!job) {
      fail(page, "theirstack", "invalid-response");
      continue;
    }
    if (appendSafeOpportunity(page, "theirstack", job, key, ctx.limit)) break;
  }
  const total = parsed.data.metadata?.total_results;
  const hasMore =
    parsed.data.data.length >= pageLimit &&
    (total === undefined || (pageNum + 1) * pageLimit < total);
  page.nextCursor = hasMore ? String(pageNum + 1) : null;
  return page;
}

export function createTheirStackProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new TypeError("Invalid TheirStack configuration");
  }
  return {
    id: "theirstack",
    capabilities: structuredClone(theirstackCapabilities),
    searchPage: (query, ctx) =>
      runTheirStackSearch(parsedConfig.data, query, ctx, deps),
  };
}
