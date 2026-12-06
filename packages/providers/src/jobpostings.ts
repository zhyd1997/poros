import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  cleanText,
  containsSecret,
  fail,
  newPage,
  normalizeEmploymentType,
  normalizeIsoTimestamp,
  normalizeSalaryPeriod,
  opportunity,
  plainText,
  publicUrl,
  requestJson,
  resolveApiKey,
  setFieldState,
  type PorosEmploymentType,
  type ProviderRuntimeDependencies,
} from "./http.js";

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
  company: z
    .object({
      name: z.string().nullish(),
    })
    .nullish(),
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

export function createJobPostingsProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid JobPostings configuration");
  const { includeDescription, includeAttributed, source } = parsedConfig.data;

  return {
    id: "jobpostings",
    capabilities: structuredClone(jobpostingsCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "jobpostings", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "jobpostings", "cancelled");

      const key = await resolveApiKey(deps, ["JOBPOSTINGS_API_KEY"]);
      if (!key) return fail(page, "jobpostings", "unauthorized");

      const params = new URLSearchParams();
      params.set("q", query.text);
      params.set("limit", String(Math.min(ctx.limit, 100)));
      params.set("include_description", String(includeDescription));
      params.set("include_attributed", String(includeAttributed));
      if (source) params.set("source", source);
      if (query.filters.remote !== undefined)
        params.set("remote", String(query.filters.remote));
      if (query.filters.employmentTypes?.length === 1) {
        const mapped = UPSTREAM_EMPLOYMENT[query.filters.employmentTypes[0]!];
        if (mapped) params.set("employment_type", mapped);
      }
      if (query.filters.publishedFrom)
        params.set("posted_after", query.filters.publishedFrom);
      if (ctx.cursor !== null) params.set("cursor", ctx.cursor);

      const payload = await requestJson(
        "jobpostings",
        "https://api.jobpostingsapi.com/v1/jobs/search?" + params.toString(),
        {
          method: "GET",
          headers: { "x-api-key": key },
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "jobpostings", "invalid-response");

      const hasMore = parsed.data.meta.has_more ?? false;
      const nextCursor = parsed.data.meta.next_cursor ?? null;
      if (hasMore && (!nextCursor || !nextCursor.trim())) {
        fail(page, "jobpostings", "invalid-response");
      }

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.data) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "jobpostings", "invalid-response");
          continue;
        }
        const data = item.data;
        const rawPostingUrl = data.url ?? data.apply_url;
        const url = rawPostingUrl ? publicUrl(rawPostingUrl) : null;
        const title = cleanText(data.title);
        if (!url || !title) {
          fail(page, "jobpostings", "invalid-response");
          continue;
        }
        const evidence: {
          field: string;
          excerpt: string;
          status?: "confirmed" | "inferred" | "unknown" | "conflicting";
        }[] = [];
        if (data.first_seen_at && cleanText(data.first_seen_at)) {
          evidence.push({
            field: "first_seen_at",
            excerpt: cleanText(data.first_seen_at),
            status: "confirmed",
          });
        }
        if (data.attribution && cleanText(data.attribution)) {
          evidence.push({
            field: "attribution",
            excerpt: cleanText(data.attribution),
            status: "confirmed",
          });
        }
        if (data.license && cleanText(data.license)) {
          evidence.push({
            field: "license",
            excerpt: cleanText(data.license),
            status: "confirmed",
          });
        }
        const job = opportunity(title, {
          provider: "jobpostings",
          postingId: data.id,
          url: url.href,
          retrievedAt,
          evidence,
        });
        if (data.apply_url) {
          const apply = publicUrl(data.apply_url);
          if (apply) job.applicationUrl = apply.href;
        }
        if (data.company?.name && cleanText(data.company.name)) {
          job.company = cleanText(data.company.name);
          setFieldState(job, "company", "confirmed");
        }
        const locParts = [
          data.location?.raw,
          [data.location?.city, data.location?.region, data.location?.country]
            .filter(Boolean)
            .join(", "),
        ]
          .map((v) => (v ? cleanText(v) : ""))
          .filter(Boolean);
        if (locParts.length) {
          job.locations = [...new Set(locParts)];
          setFieldState(job, "locations", "confirmed");
        }
        if (
          data.location?.remote_scope &&
          cleanText(data.location.remote_scope)
        ) {
          const scope = cleanText(data.location.remote_scope);
          job.geoRestrictions = [scope];
          setFieldState(job, "geoRestrictions", "confirmed");
          job.sources[0]!.evidence.push({
            field: "geoRestrictions",
            excerpt: scope,
            status: "confirmed",
          });
        }
        if (data.work_arrangement === "remote") {
          job.remoteEligible = true;
          setFieldState(job, "remoteEligible", "confirmed");
        } else if (
          data.work_arrangement === "onsite" ||
          data.work_arrangement === "hybrid"
        ) {
          job.remoteEligible = false;
          setFieldState(job, "remoteEligible", "confirmed");
        }
        const emp = normalizeEmploymentType(data.employment_type);
        if (emp) {
          job.employmentTypes = [emp];
          setFieldState(job, "employmentTypes", "confirmed");
        }
        if (data.seniority && cleanText(data.seniority)) {
          job.seniority = cleanText(data.seniority);
          setFieldState(job, "seniority", "confirmed");
        }
        if (typeof data.visa_sponsorship === "boolean") {
          job.visaSponsorship = data.visa_sponsorship;
          setFieldState(job, "visaSponsorship", "confirmed");
        }
        const skills = (data.skills ?? []).map(cleanText).filter(Boolean);
        if (skills.length) {
          job.requiredSkills = [...new Set(skills)];
          setFieldState(job, "requiredSkills", "confirmed");
        }
        if (data.salary) {
          const min = data.salary.min ?? null;
          const max = data.salary.max ?? null;
          const period = normalizeSalaryPeriod(data.salary.period);
          if (
            (min !== null || max !== null) &&
            (min === null || max === null || min <= max)
          ) {
            job.salary = {
              min,
              max,
              currency: data.salary.currency ?? null,
              period,
            };
            setFieldState(job, "salary", "confirmed");
          }
        }
        if (data.language && cleanText(data.language)) {
          job.language = cleanText(data.language);
          setFieldState(job, "language", "confirmed");
        }
        const posted = normalizeIsoTimestamp(data.posted_at);
        if (posted) {
          job.publishedAt = posted.timestamp;
          setFieldState(job, "publishedAt", "confirmed");
        }
        const updated = normalizeIsoTimestamp(data.updated_at);
        if (updated) {
          job.updatedAt = updated.timestamp;
          setFieldState(job, "updatedAt", "confirmed");
        }
        const desc = plainText(
          data.description ?? data.description_snippet ?? "",
        );
        if (desc) job.excerpt = desc.slice(0, 2000) || null;
        enrichOpportunityFromText(job, {
          title,
          text: desc,
          locationText: data.location?.raw,
        });
        if (containsSecret(job, key)) {
          fail(page, "jobpostings", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      page.nextCursor =
        hasMore && nextCursor && nextCursor.trim() ? nextCursor : null;
      return page;
    },
  };
}
