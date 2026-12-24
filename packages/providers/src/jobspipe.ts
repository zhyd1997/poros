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
  applySalaryRange,
  collectMappedOpportunities,
  isValidLimitAndCursor,
  pushCleanEvidence,
  setCleanTextField,
  setUniqueCleanList,
  type EvidenceItem,
} from "./http/mapping.js";

const terms = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[^\p{Cc}]+$/u),
  )
  .min(1)
  .max(25);
// ISO 3166-1 alpha-2. Reject region aliases, including EU, even in explicit options.
const countries = new Set(
  "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(
    " ",
  ),
);
const configSchema = z.strictObject({
  countryCodes: z
    .array(z.string().refine((code) => countries.has(code)))
    .min(1)
    .max(25)
    .optional(),
  seniorities: terms.optional(),
  excludeTitles: terms.optional(),
  excludeDescriptions: terms.optional(),
  companyNames: terms.optional(),
  partialCompanyNames: terms.optional(),
  includeTotalResults: z.boolean().optional(),
  sources: z
    .array(z.string().regex(/^[a-z0-9_-]{1,64}$/i))
    .min(1)
    .optional(),
  searchField: z.enum(["title", "description"]).default("title"),
  sandbox: z.boolean().default(false),
});

const envelopeSchema = z.object({
  metadata: z
    .object({
      total_results: z.int().nonnegative().nullish(),
      next_cursor: z.string().min(1).nullish(),
    })
    .optional(),
  data: z.array(z.unknown()),
});

const rowSchema = z.object({
  id: z.union([z.string().min(1), z.int().positive()]),
  job_title: z.string(),
  company: z.string().nullish(),
  location: z.string().nullish(),
  country_code: z.string().nullish(),
  remote: z.boolean().nullish(),
  seniority: z.string().nullish(),
  employment_type: z.string().nullish(),
  min_annual_salary_usd: z.number().nonnegative().nullish(),
  max_annual_salary_usd: z.number().nonnegative().nullish(),
  date_posted: z.string().nullish(),
  discovered_at: z.string().nullish(),
  technology_slugs: z.array(z.string()).nullish(),
  description: z.string().nullish(),
  final_url: z.string().nullish(),
  url: z.string().nullish(),
});

const UPSTREAM_EMPLOYMENT: Partial<Record<PorosEmploymentType, string>> = {
  "full-time": "full-time",
  "part-time": "part-time",
  contract: "contract",
  temporary: "temporary",
  internship: "internship",
};

export const jobsPipeOptions = Object.keys(configSchema.shape);
export const jobspipeCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom", "publishedUntil"],
};

type JobsPipeConfig = z.infer<typeof configSchema>;

function addOptions(cfg: JobsPipeConfig, body: Record<string, unknown>) {
  if (cfg.countryCodes) body.job_country_code_or = cfg.countryCodes;
  if (cfg.seniorities) body.job_seniority_or = cfg.seniorities;
  if (cfg.excludeTitles) body.job_title_not = cfg.excludeTitles;
  if (cfg.excludeDescriptions) body.description_not = cfg.excludeDescriptions;
  if (cfg.companyNames) body.company_name_or = cfg.companyNames;
  if (cfg.partialCompanyNames)
    body.company_name_partial_match_or = cfg.partialCompanyNames;
  if (cfg.includeTotalResults !== undefined)
    body.include_total_results = cfg.includeTotalResults;
  if (cfg.sources) body.source_or = cfg.sources;
}
function buildJobsPipeBody(
  cfg: JobsPipeConfig,
  query: SearchQuery,
  ctx: ProviderContext,
): Record<string, unknown> {
  const body: Record<string, unknown> = { limit: Math.min(ctx.limit, 500) };
  if (cfg.searchField === "description") body.description_or = [query.text];
  else body.job_title_or = [query.text];
  addOptions(cfg, body);
  if (query.filters.remote !== undefined) body.remote = query.filters.remote;
  if (query.filters.employmentTypes?.length) {
    const mapped = query.filters.employmentTypes.map(
      (t) => UPSTREAM_EMPLOYMENT[t],
    );
    if (mapped.every((v): v is string => v !== undefined)) {
      body.employment_type_or = mapped;
    }
  }
  if (query.filters.publishedFrom) {
    body.posted_at_gte = query.filters.publishedFrom.slice(0, 10);
  }
  if (query.filters.publishedUntil) {
    body.posted_at_lte = query.filters.publishedUntil.slice(0, 10);
  }
  if (ctx.cursor !== null) body.cursor = ctx.cursor;
  return body;
}

function jobsPipeEmployment(value: string | null | undefined) {
  return value === "temporary" || value === "internship"
    ? value
    : normalizeEmploymentType(value);
}
function mapJobsPipeRow(
  raw: unknown,
  retrievedAt: string,
): JobOpportunity | null {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return null;
  const data = item.data;
  const primaryRawUrl = data.final_url ?? data.url;
  const url = primaryRawUrl ? publicUrl(primaryRawUrl) : null;
  const title = cleanText(data.job_title);
  if (!url || !title) return null;

  const evidence: EvidenceItem[] = [];
  pushCleanEvidence(evidence, "discovered_at", data.discovered_at);
  const job = opportunity(title, {
    provider: "jobspipe",
    postingId: String(data.id),
    url: url.href,
    retrievedAt,
    evidence,
  });
  const applyUrl = data.final_url ? publicUrl(data.final_url) : null;
  if (applyUrl) job.applicationUrl = applyUrl.href;
  setCleanTextField(job, "company", data.company);
  setUniqueCleanList(job, "locations", [data.location, data.country_code]);
  if (typeof data.remote === "boolean") {
    job.remoteEligible = data.remote;
    setFieldState(job, "remoteEligible", "confirmed");
  }
  setCleanTextField(job, "seniority", data.seniority);
  const emp = jobsPipeEmployment(data.employment_type);
  if (emp) {
    job.employmentTypes = [emp];
    setFieldState(job, "employmentTypes", "confirmed");
  }
  applySalaryRange(job, {
    min: data.min_annual_salary_usd ?? null,
    max: data.max_annual_salary_usd ?? null,
    currency: "USD",
    periodFixed: "year",
  });
  applyNormalizedPublishedAt(job, data.date_posted, "confirmed");
  setUniqueCleanList(job, "requiredSkills", data.technology_slugs ?? []);
  const desc = data.description ? plainText(data.description) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: desc,
    locationText: data.location,
  });
  return job;
}

async function runJobsPipeSearch(
  cfg: JobsPipeConfig,
  endpoint: string,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  if (!isValidLimitAndCursor(ctx)) {
    return fail(page, "jobspipe", "invalid-request");
  }
  if (ctx.signal.aborted) return fail(page, "jobspipe", "cancelled");
  const key = cfg.sandbox
    ? null
    : await resolveApiKey(deps, ["JOBSPIPE_API_KEY"]);
  if (!cfg.sandbox && !key) return fail(page, "jobspipe", "unauthorized");

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(key ? { Authorization: "Bearer " + key } : {}),
  };
  const payload = await requestJson({
    provider: "jobspipe",
    url: endpoint,
    init: {
      method: "POST",
      headers,
      body: JSON.stringify(buildJobsPipeBody(cfg, query, ctx)),
    },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "jobspipe", "invalid-response");

  const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
  collectMappedOpportunities({
    rows: parsed.data.data,
    mapRow: (raw) => mapJobsPipeRow(raw, retrievedAt),
    provider: "jobspipe",
    secret: key,
    limit: ctx.limit,
    page,
  });
  if (cfg.includeTotalResults && parsed.data.metadata?.total_results != null)
    page.upstreamTotal = parsed.data.metadata.total_results;
  const next = parsed.data.metadata?.next_cursor ?? null;
  page.nextCursor = next?.trim() ? next : null;
  return page;
}

export function createJobsPipeProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new TypeError("Invalid JobsPipe configuration");
  }
  const cfg = parsedConfig.data;
  const endpoint = cfg.sandbox
    ? "https://api.jobspipe.dev/v1/sandbox/jobs/search"
    : "https://api.jobspipe.dev/v1/jobs/search";
  return {
    id: "jobspipe",
    capabilities: {
      ...structuredClone(jobspipeCapabilities),
      supportedEmploymentTypes: Object.keys(
        UPSTREAM_EMPLOYMENT,
      ) as PorosEmploymentType[],
    },
    searchPage: (query, ctx) =>
      runJobsPipeSearch(cfg, endpoint, query, ctx, deps),
  };
}
