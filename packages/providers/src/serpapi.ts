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
  cleanText,
  fail,
  newPage,
  normalizeEmploymentType,
  opportunity,
  publicUrl,
  requestJson,
  setFieldState,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  collectMappedOpportunities,
  prepareKeyedSearch,
  pushCleanEvidence,
  setCleanTextField,
  type EvidenceItem,
} from "./http/mapping.js";

const configSchema = z.strictObject({
  gl: z
    .string()
    .regex(/^[a-z]{2}$/i)
    .optional(),
  hl: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i)
    .optional(),
  location: z.string().trim().min(1).max(128).optional(),
  googleDomain: z
    .string()
    .regex(/^google\.[a-z.]{2,12}$/i)
    .optional(),
});

const envelopeSchema = z.object({
  error: z.string().optional(),
  jobs_results: z.array(z.unknown()).optional(),
  serpapi_pagination: z
    .object({ next_page_token: z.string().min(1).nullish() })
    .optional(),
});

const rowSchema = z.object({
  job_id: z.string().min(1).nullish(),
  title: z.string(),
  company_name: z.string().nullish(),
  location: z.string().nullish(),
  via: z.string().nullish(),
  share_link: z.string().nullish(),
  description: z.string().nullish(),
  detected_extensions: z
    .object({
      posted_at: z.string().nullish(),
      schedule_type: z.string().nullish(),
      work_from_home: z.boolean().nullish(),
      salary: z.string().nullish(),
    })
    .nullish(),
  apply_options: z
    .array(
      z.object({ title: z.string().nullish(), link: z.string().nullish() }),
    )
    .nullish(),
});

export const serpapiCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["language"],
};

type SerpApiConfig = z.infer<typeof configSchema>;

function buildSerpApiUrl(
  cfg: SerpApiConfig,
  query: SearchQuery,
  ctx: ProviderContext,
  key: string,
): string {
  const params = new URLSearchParams();
  params.set("engine", "google_jobs");
  params.set("q", query.text);
  params.set("api_key", key);
  if (cfg.gl) params.set("gl", cfg.gl.toLowerCase());
  const language =
    query.filters.language &&
    /^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i.test(query.filters.language)
      ? query.filters.language.toLowerCase()
      : cfg.hl?.toLowerCase();
  if (language) params.set("hl", language);
  if (cfg.location) params.set("location", cfg.location);
  if (cfg.googleDomain) {
    params.set("google_domain", cfg.googleDomain.toLowerCase());
  }
  if (ctx.cursor !== null) params.set("next_page_token", ctx.cursor);
  return "https://serpapi.com/search.json?" + params.toString();
}

function mapSerpApiRow(
  raw: unknown,
  retrievedAt: string,
): JobOpportunity | null {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return null;
  const data = item.data;
  const firstApplyRaw = data.apply_options?.find((opt) =>
    opt.link ? publicUrl(opt.link) !== null : false,
  )?.link;
  const applyUrl = firstApplyRaw ? publicUrl(firstApplyRaw) : null;
  const primaryUrl =
    applyUrl ?? (data.share_link ? publicUrl(data.share_link) : null);
  const title = cleanText(data.title);
  if (!primaryUrl || !title) return null;

  const evidence: EvidenceItem[] = [];
  pushCleanEvidence(evidence, "via", data.via);
  pushCleanEvidence(
    evidence,
    "relative_posted_at",
    data.detected_extensions?.posted_at,
    "inferred",
  );
  const job = opportunity(title, {
    provider: "serpapi",
    postingId: data.job_id ? cleanText(data.job_id) : null,
    url: primaryUrl.href,
    retrievedAt,
    evidence,
  });
  if (applyUrl) job.applicationUrl = applyUrl.href;
  setCleanTextField(job, "company", data.company_name);
  if (data.location && cleanText(data.location)) {
    job.locations = [cleanText(data.location)];
    setFieldState(job, "locations", "confirmed");
  }
  if (data.detected_extensions?.work_from_home === true) {
    job.remoteEligible = true;
    setFieldState(job, "remoteEligible", "confirmed");
  }
  const emp = normalizeEmploymentType(data.detected_extensions?.schedule_type);
  if (emp) {
    job.employmentTypes = [emp];
    setFieldState(job, "employmentTypes", "confirmed");
  }
  const desc = data.description ? cleanText(data.description) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: [desc, data.detected_extensions?.salary ?? ""].join(" "),
    locationText: data.location,
  });
  return job;
}

async function runSerpApiSearch(
  cfg: SerpApiConfig,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  const key = await prepareKeyedSearch(
    "serpapi",
    ["SERPAPI_API_KEY", "SERPAPI_KEY"],
    ctx,
    deps,
    page,
  );
  if (!key) return page;

  const payload = await requestJson({
    provider: "serpapi",
    url: buildSerpApiUrl(cfg, query, ctx, key),
    init: { method: "GET" },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "serpapi", "invalid-response");
  if (parsed.data.error && !parsed.data.jobs_results?.length) {
    return /hasn't returned any results/i.test(parsed.data.error)
      ? page
      : fail(page, "serpapi", "unavailable", false);
  }
  const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
  collectMappedOpportunities({
    rows: parsed.data.jobs_results ?? [],
    mapRow: (raw) => mapSerpApiRow(raw, retrievedAt),
    provider: "serpapi",
    secret: key,
    limit: ctx.limit,
    page,
  });
  const token = parsed.data.serpapi_pagination?.next_page_token ?? null;
  page.nextCursor = token?.trim() && !token.includes(key) ? token : null;
  return page;
}

export function createSerpApiProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new TypeError("Invalid SerpApi configuration");
  }
  return {
    id: "serpapi",
    capabilities: structuredClone(serpapiCapabilities),
    searchPage: (query, ctx) =>
      runSerpApiSearch(parsedConfig.data, query, ctx, deps),
  };
}
