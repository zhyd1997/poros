import type {
  JobOpportunity,
  ProviderCapabilities,
  ProviderContext,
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
  publicUrl,
  requestJson,
  resolveApiKey,
  setFieldState,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  applySalaryRange,
  applyUpdatedTimestamp,
  collectMappedOpportunities,
  isValidLimitAndCursor,
  setCleanTextField,
  setUniqueCleanList,
} from "./http/mapping.js";

const provider = "thejobsapi";
const configSchema = z.strictObject({
  country: z.enum(["US", "GB", "CA", "AU", "DE"]).default("US"),
  sandbox: z.boolean().default(false),
});
const envelope = z.object({
  jobs: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
  sample: z
    .object({ size: z.int().nonnegative(), matched: z.int().nonnegative() })
    .optional(),
});
const row = z.object({
  id: z.union([z.int(), z.string().trim().min(1)]),
  title: z.string(),
  organization: z.string().nullish(),
  url: z.string(),
  apply_url: z.string().nullish(),
  locations: z.array(z.object({ label: z.string().nullish() })).nullish(),
  remote: z.boolean().nullish(),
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
  employment_types: z.array(z.string()).nullish(),
  posted_at: z.string().nullish(),
  updated_at: z.string().nullish(),
  description_text: z.string().nullish(),
});

export const theJobsApiCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote"],
};

function mapRow(raw: unknown, retrievedAt: string): JobOpportunity | null {
  const parsed = row.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const url = publicUrl(data.url);
  const title = cleanText(data.title);
  if (!url || !title) return null;
  const job = opportunity(title, {
    provider,
    postingId: String(data.id),
    url: url.href,
    retrievedAt,
    evidence: [],
  });
  const apply = data.apply_url ? publicUrl(data.apply_url) : null;
  if (apply) job.applicationUrl = apply.href;
  setCleanTextField(job, "company", data.organization);
  setUniqueCleanList(
    job,
    "locations",
    (data.locations ?? []).map((loc) => loc.label),
  );
  if (typeof data.remote === "boolean") {
    job.remoteEligible = data.remote;
    setFieldState(job, "remoteEligible", "confirmed");
  }
  const types = (data.employment_types ?? [])
    .map(normalizeEmploymentType)
    .filter((t) => t !== null);
  if (types.length) {
    job.employmentTypes = [...new Set(types)];
    setFieldState(job, "employmentTypes", "confirmed");
  }
  if (data.salary)
    applySalaryRange(job, {
      min: data.salary.min || null,
      max: data.salary.max ?? null,
      currency: data.salary.currency ?? null,
      periodRaw: data.salary.period,
    });
  applyNormalizedPublishedAt(job, data.posted_at, "confirmed");
  applyUpdatedTimestamp(job, data.updated_at);
  const text = data.description_text ?? "";
  applyDescriptionContent(job, text);
  enrichOpportunityFromText(job, {
    title,
    text,
    locationText: job.locations?.[0],
  });
  return job;
}

function searchUrl(
  cfg: z.infer<typeof configSchema>,
  query: SearchQuery,
  ctx: ProviderContext,
) {
  const url = new URL(
    cfg.sandbox
      ? "https://api.thejobsapi.com/v1/demo/jobs"
      : "https://api.thejobsapi.com/v1/jobs",
  );
  if (query.text.trim()) url.searchParams.set("title", query.text);
  url.searchParams.set("limit", String(Math.min(100, ctx.limit)));
  if (!cfg.sandbox) url.searchParams.set("country", cfg.country);
  if (query.filters.remote !== undefined)
    url.searchParams.set("remote", String(query.filters.remote));
  if (ctx.cursor) url.searchParams.set("cursor", ctx.cursor);
  return url.href;
}

function mapPage(
  page: ReturnType<typeof newPage>,
  payload: unknown,
  key: string | null,
  limit: number,
  retrievedAt: string,
) {
  const sandbox = key === null;
  const parsed = envelope.safeParse(payload);
  if (!parsed.success || (sandbox && !parsed.data.sample))
    return fail(page, provider, "invalid-response");
  collectMappedOpportunities({
    rows: parsed.data.jobs,
    mapRow: (raw) => mapRow(raw, retrievedAt),
    provider,
    secret: key,
    limit,
    page,
  });
  if (sandbox && parsed.data.sample)
    page.upstreamTotal = parsed.data.sample.matched;
  const next = parsed.data.next_cursor;
  if (next && key && next.includes(key))
    return fail(page, provider, "invalid-response");
  page.nextCursor = next?.trim() ? next : null;
  return page;
}

async function search(
  cfg: z.infer<typeof configSchema>,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
) {
  const page = newPage();
  if (!isValidLimitAndCursor(ctx) || (cfg.sandbox && query.text.length > 100)) {
    return fail(page, provider, "invalid-request");
  }
  if (ctx.signal.aborted) return fail(page, provider, "cancelled");
  const key = cfg.sandbox
    ? null
    : await resolveApiKey(deps, ["THEJOBSAPI_KEY"]);
  if (!cfg.sandbox && !key) return fail(page, provider, "unauthorized");

  const payload = await requestJson({
    provider,
    url: searchUrl(cfg, query, ctx),
    ctx,
    deps,
    page,
    init: {
      method: "GET",
      headers: key ? { Authorization: "Bearer " + key } : {},
    },
  });
  if (page.errors.length) return page;
  return mapPage(
    page,
    payload,
    key,
    ctx.limit,
    (deps.now?.() ?? new Date()).toISOString(),
  );
}

export function createTheJobsApiProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const cfg = configSchema.safeParse(config);
  if (!cfg.success || (cfg.data.sandbox && cfg.data.country !== "US")) {
    throw new TypeError("Invalid The Jobs API configuration");
  }
  return {
    id: provider,
    capabilities: structuredClone(theJobsApiCapabilities),
    searchPage: (query, ctx) => search(cfg.data, query, ctx, deps),
  };
}
