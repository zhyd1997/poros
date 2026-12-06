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
};

export const jobspipeCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom", "publishedUntil"],
};

export function createJobsPipeProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid JobsPipe configuration");
  const { sources, searchField, sandbox } = parsedConfig.data;
  const endpoint = sandbox
    ? "https://api.jobspipe.dev/v1/sandbox/jobs/search"
    : "https://api.jobspipe.dev/v1/jobs/search";

  return {
    id: "jobspipe",
    capabilities: structuredClone(jobspipeCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "jobspipe", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "jobspipe", "cancelled");

      let key: string | null = null;
      if (!sandbox) {
        key = await resolveApiKey(deps, ["JOBSPIPE_API_KEY"]);
        if (!key) return fail(page, "jobspipe", "unauthorized");
      }

      const body: Record<string, unknown> = {
        limit: Math.min(ctx.limit, 500),
      };
      if (searchField === "description") body.description_or = [query.text];
      else body.job_title_or = [query.text];

      if (sources) body.source_or = sources;
      if (query.filters.remote !== undefined)
        body.remote = query.filters.remote;
      if (query.filters.employmentTypes?.length) {
        const mapped = query.filters.employmentTypes.map(
          (t) => UPSTREAM_EMPLOYMENT[t],
        );
        if (mapped.every((v): v is string => v !== undefined))
          body.employment_type_or = mapped;
      }
      if (query.filters.publishedFrom)
        body.posted_at_gte = query.filters.publishedFrom.slice(0, 10);
      if (query.filters.publishedUntil)
        body.posted_at_lte = query.filters.publishedUntil.slice(0, 10);
      if (ctx.cursor !== null) body.cursor = ctx.cursor;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (key) headers.Authorization = "Bearer " + key;

      const payload = await requestJson(
        "jobspipe",
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "jobspipe", "invalid-response");

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.data) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "jobspipe", "invalid-response");
          continue;
        }
        const data = item.data;
        const primaryRawUrl = data.final_url ?? data.url;
        const url = primaryRawUrl ? publicUrl(primaryRawUrl) : null;
        const title = cleanText(data.job_title);
        if (!url || !title) {
          fail(page, "jobspipe", "invalid-response");
          continue;
        }
        const evidence: {
          field: string;
          excerpt: string;
          status?: "confirmed" | "inferred" | "unknown" | "conflicting";
        }[] = [];
        if (data.discovered_at && cleanText(data.discovered_at)) {
          evidence.push({
            field: "discovered_at",
            excerpt: cleanText(data.discovered_at),
            status: "confirmed",
          });
        }
        const job = opportunity(title, {
          provider: "jobspipe",
          postingId: String(data.id),
          url: url.href,
          retrievedAt,
          evidence,
        });
        if (data.final_url) {
          const applyUrl = publicUrl(data.final_url);
          if (applyUrl) job.applicationUrl = applyUrl.href;
        }
        if (data.company && cleanText(data.company)) {
          job.company = cleanText(data.company);
          setFieldState(job, "company", "confirmed");
        }
        const locs = [data.location, data.country_code]
          .map((v) => (v ? cleanText(v) : ""))
          .filter(Boolean);
        if (locs.length) {
          job.locations = [...new Set(locs)];
          setFieldState(job, "locations", "confirmed");
        }
        if (typeof data.remote === "boolean") {
          job.remoteEligible = data.remote;
          setFieldState(job, "remoteEligible", "confirmed");
        }
        if (data.seniority && cleanText(data.seniority)) {
          job.seniority = cleanText(data.seniority);
          setFieldState(job, "seniority", "confirmed");
        }
        const emp = normalizeEmploymentType(data.employment_type);
        if (emp) {
          job.employmentTypes = [emp];
          setFieldState(job, "employmentTypes", "confirmed");
        }
        const minSal = data.min_annual_salary_usd ?? null;
        const maxSal = data.max_annual_salary_usd ?? null;
        if (
          (minSal !== null || maxSal !== null) &&
          (minSal === null || maxSal === null || minSal <= maxSal)
        ) {
          job.salary = {
            min: minSal,
            max: maxSal,
            currency: "USD",
            period: "year",
          };
          setFieldState(job, "salary", "confirmed");
        }
        const posted = normalizeIsoTimestamp(data.date_posted);
        if (posted) {
          job.publishedAt = posted.timestamp;
          setFieldState(job, "publishedAt", "confirmed");
          if (posted.dateOnly) {
            job.sources[0]!.evidence.push({
              field: "publishedAt",
              excerpt: data.date_posted!.trim(),
              status: "confirmed",
            });
          }
        }
        const skills = (data.technology_slugs ?? [])
          .map(cleanText)
          .filter(Boolean);
        if (skills.length) {
          job.requiredSkills = [...new Set(skills)];
          setFieldState(job, "requiredSkills", "confirmed");
        }
        const desc = data.description ? plainText(data.description) : "";
        if (desc) job.excerpt = desc.slice(0, 2000) || null;
        enrichOpportunityFromText(job, {
          title,
          text: desc,
          locationText: data.location,
        });
        if (key && containsSecret(job, key)) {
          fail(page, "jobspipe", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      const next = parsed.data.metadata?.next_cursor ?? null;
      page.nextCursor = next && next.trim() ? next : null;
      return page;
    },
  };
}
