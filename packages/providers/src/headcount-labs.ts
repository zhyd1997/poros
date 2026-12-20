import type {
  FieldState,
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
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  appendSafeOpportunity,
  applyRemoteArrangement,
  applySalaryRange,
  applyUpdatedTimestamp,
  prepareKeyedSearch,
  pushCleanEvidence,
  setCleanTextField,
  type EvidenceItem,
} from "./http/mapping.js";

const configSchema = z.strictObject({
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  source: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/i)
    .optional(),
});

function stateValue<T extends z.ZodTypeAny>(inner: T) {
  return z.union([
    z.object({ state: z.string(), value: inner.nullish() }),
    inner,
    z.null(),
  ]);
}

function unwrap<T>(
  raw: { state: string; value?: T | null } | T | null | undefined,
): { value: T | null; fieldState: FieldState } {
  if (raw === null || raw === undefined) {
    return { value: null, fieldState: "unknown" };
  }
  if (typeof raw === "object" && "state" in (raw as Record<string, unknown>)) {
    const obj = raw as { state: string; value?: T | null };
    if (obj.value === null || obj.value === undefined) {
      return { value: null, fieldState: "unknown" };
    }
    return {
      value: obj.value,
      fieldState: obj.state === "known" ? "confirmed" : "inferred",
    };
  }
  return { value: raw as T, fieldState: "confirmed" };
}

const locationObjSchema = z.object({
  city: z.string().nullish(),
  region: z.string().nullish(),
  country: z.string().nullish(),
});

const postingSchema = z.object({
  posting_id: z.string().nullish(),
  source: z.string().nullish(),
  source_type: z.string().nullish(),
  source_posting_id: z.string().nullish(),
  posting_url: stateValue(z.string()).optional(),
  application_url: stateValue(z.string()).optional(),
  posted_at: stateValue(z.string()).optional(),
  employment_type: stateValue(z.string()).optional(),
  pay_min: z.number().nonnegative().nullish(),
  pay_max: z.number().nonnegative().nullish(),
  pay_currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullish(),
  pay_interval: z.string().nullish(),
});

const rowSchema = z.object({
  job_id: z.string().min(1),
  title: stateValue(z.string()),
  employer_name: stateValue(z.string()).optional(),
  description: stateValue(z.string()).optional(),
  work_arrangement: stateValue(z.string()).optional(),
  employment_type: stateValue(z.string()).optional(),
  locations: z.array(stateValue(locationObjSchema)).nullish(),
  posted_at: stateValue(z.string()).optional(),
  job_first_seen_at: z.string().nullish(),
  job_updated_at: z.string().nullish(),
  postings: z.array(postingSchema).nullish(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
});

export const headcountLabsCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "publishedFrom", "publishedUntil"],
};

type HeadcountConfig = z.infer<typeof configSchema>;
type HeadcountRow = z.infer<typeof rowSchema>;
type HeadcountPosting = z.infer<typeof postingSchema>;

function buildHeadcountUrl(
  cfg: HeadcountConfig,
  query: SearchQuery,
  ctx: ProviderContext,
): string {
  const params = new URLSearchParams();
  params.set("currentness", "current");
  params.set("q", query.text);
  params.set("limit", String(Math.min(ctx.limit, 250)));
  if (cfg.country) params.set("country", cfg.country);
  if (cfg.source) params.set("source", cfg.source);
  if (query.filters.remote === true) params.set("work_arrangement", "remote");
  if (query.filters.publishedFrom) {
    params.set("posted_since", query.filters.publishedFrom);
  }
  if (query.filters.publishedUntil) {
    params.set("posted_until", query.filters.publishedUntil);
  }
  if (ctx.cursor !== null) params.set("cursor", ctx.cursor);
  return "https://api.headcountlabs.com/v1/jobs?" + params.toString();
}

function resolvePrimaryField(
  top: { value: string | null; fieldState: FieldState },
  postingField: { value: string | null; fieldState: FieldState } | undefined,
): { value: string | null; fieldState: FieldState } {
  return top.value
    ? top
    : (postingField ?? { value: null, fieldState: "confirmed" });
}

function applyHeadcountLocations(
  job: JobOpportunity,
  rawLocations: HeadcountRow["locations"],
): string | undefined {
  const locs: string[] = [];
  let locState: FieldState = "confirmed";
  for (const locEntry of rawLocations ?? []) {
    const loc = unwrap(locEntry);
    if (!loc.value) continue;
    const formatted = [loc.value.city, loc.value.region, loc.value.country]
      .filter(Boolean)
      .map((part) => cleanText(part!))
      .join(", ");
    if (!formatted) continue;
    locs.push(formatted);
    if (loc.fieldState === "inferred") locState = "inferred";
  }
  if (locs.length) {
    job.locations = [...new Set(locs)];
    setFieldState(job, "locations", locState);
  }
  return locs[0];
}

function applyPrimaryPostingFields(
  job: JobOpportunity,
  data: HeadcountRow,
  primaryPosting: HeadcountPosting | undefined,
): void {
  const applyRaw = primaryPosting
    ? unwrap(primaryPosting.application_url).value
    : null;
  const applyUrl = applyRaw ? publicUrl(applyRaw) : null;
  if (applyUrl) job.applicationUrl = applyUrl.href;

  const empField = resolvePrimaryField(
    unwrap(data.employment_type),
    primaryPosting ? unwrap(primaryPosting.employment_type) : undefined,
  );
  const emp = normalizeEmploymentType(empField.value);
  if (emp) {
    job.employmentTypes = [emp];
    setFieldState(job, "employmentTypes", empField.fieldState);
  }

  const postedField = resolvePrimaryField(
    unwrap(data.posted_at),
    primaryPosting ? unwrap(primaryPosting.posted_at) : undefined,
  );
  applyNormalizedPublishedAt(job, postedField.value, postedField.fieldState);

  if (primaryPosting) {
    applySalaryRange(job, {
      min: primaryPosting.pay_min ?? null,
      max: primaryPosting.pay_max ?? null,
      currency: primaryPosting.pay_currency ?? null,
      periodRaw: primaryPosting.pay_interval,
    });
  }
}

function mapHeadcountRow(
  raw: unknown,
  retrievedAt: string,
): JobOpportunity | null {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return null;
  const data = item.data;
  const titleField = unwrap(data.title);
  const title = titleField.value ? cleanText(titleField.value) : "";
  const primaryPosting = data.postings?.find((p) => {
    const u = unwrap(p.posting_url).value;
    return u ? publicUrl(u) !== null : false;
  });
  const urlStr = primaryPosting
    ? unwrap(primaryPosting.posting_url).value
    : null;
  const url = urlStr ? publicUrl(urlStr) : null;
  if (!title || !url) return null;

  const upstreamSource =
    primaryPosting?.source ?? primaryPosting?.source_type ?? null;
  const postingId =
    upstreamSource && primaryPosting?.source_posting_id
      ? `${upstreamSource}:${primaryPosting.source_posting_id}`
      : data.job_id;
  const evidence: EvidenceItem[] = [
    {
      field: "attribution",
      excerpt: "Headcount Labs (https://headcountlabs.com) · ODbL 1.0",
      status: "confirmed",
    },
  ];
  pushCleanEvidence(evidence, "first_seen_at", data.job_first_seen_at);
  const job = opportunity(title, {
    provider: "headcount-labs",
    postingId,
    url: url.href,
    retrievedAt,
    evidence,
  });
  const employer = unwrap(data.employer_name);
  setCleanTextField(job, "company", employer.value, employer.fieldState);
  const arrangement = unwrap(data.work_arrangement);
  applyRemoteArrangement(job, arrangement.value, arrangement.fieldState);
  applyPrimaryPostingFields(job, data, primaryPosting);
  const firstLocation = applyHeadcountLocations(job, data.locations);
  applyUpdatedTimestamp(job, data.job_updated_at);
  const descField = unwrap(data.description);
  const desc = descField.value ? plainText(descField.value) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: desc,
    locationText: firstLocation,
  });
  return job;
}

async function runHeadcountSearch(
  cfg: HeadcountConfig,
  query: SearchQuery,
  ctx: ProviderContext,
  deps: ProviderRuntimeDependencies,
): Promise<ProviderSearchResult> {
  const page = newPage();
  const key = await prepareKeyedSearch(
    "headcount-labs",
    ["HEADCOUNTLABS_API_KEY"],
    ctx,
    deps,
    page,
  );
  if (!key) return page;
  const payload = await requestJson({
    provider: "headcount-labs",
    url: buildHeadcountUrl(cfg, query, ctx),
    init: { method: "GET", headers: { Authorization: "Bearer " + key } },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "headcount-labs", "invalid-response");

  const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
  for (const raw of parsed.data.data) {
    const job = mapHeadcountRow(raw, retrievedAt);
    if (!job) {
      fail(page, "headcount-labs", "invalid-response");
      continue;
    }
    if (appendSafeOpportunity(page, "headcount-labs", job, key, ctx.limit)) {
      break;
    }
  }
  const next = parsed.data.next_cursor ?? null;
  page.nextCursor = next && next.trim() ? next : null;
  return page;
}

export function createHeadcountLabsProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new TypeError("Invalid Headcount Labs configuration");
  }
  return {
    id: "headcount-labs",
    capabilities: structuredClone(headcountLabsCapabilities),
    searchPage: (query, ctx) =>
      runHeadcountSearch(parsedConfig.data, query, ctx, deps),
  };
}
