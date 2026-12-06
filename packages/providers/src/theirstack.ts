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
  company_object: z
    .object({
      name: z.string().nullish(),
    })
    .nullish(),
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

export function createTheirStackProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid TheirStack configuration");
  const { defaultMaxAgeDays, countryCodes, companyDomains } = parsedConfig.data;

  return {
    id: "theirstack",
    capabilities: structuredClone(theirstackCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      const pageNum = ctx.cursor === null ? 0 : Number(ctx.cursor);
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        !Number.isSafeInteger(pageNum) ||
        pageNum < 0 ||
        (ctx.cursor !== null && String(pageNum) !== ctx.cursor)
      )
        return fail(page, "theirstack", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "theirstack", "cancelled");

      const key = await resolveApiKey(deps, ["THEIRSTACK_API_KEY"]);
      if (!key) return fail(page, "theirstack", "unauthorized");

      const pageLimit = Math.min(ctx.limit, 500);
      // TheirStack rejects commas inside job_title_or entries (HTTP 422).
      const cleanQuery = cleanText(query.text.replace(/,/g, " "));
      if (!cleanQuery) return fail(page, "theirstack", "invalid-request");

      const body: Record<string, unknown> = {
        job_title_or: [cleanQuery],
        page: pageNum,
        limit: pageLimit,
      };
      if (countryCodes) body.job_country_code_or = countryCodes;
      if (companyDomains) body.company_domain_or = companyDomains;

      if (query.filters.remote === true) body.workplace_types_or = ["remote"];
      else if (query.filters.remote === false)
        body.workplace_types_or = ["on_site", "hybrid"];

      if (query.filters.employmentTypes?.length) {
        const mapped = query.filters.employmentTypes.map(
          (t) => UPSTREAM_EMPLOYMENT[t],
        );
        if (mapped.every((v): v is string => v !== undefined))
          body.employment_statuses_or = mapped;
      }

      // TheirStack mandates at least one posted_at_* or company filter on every search.
      if (query.filters.publishedFrom)
        body.posted_at_gte = query.filters.publishedFrom.slice(0, 10);
      if (query.filters.publishedUntil)
        body.posted_at_lte = query.filters.publishedUntil.slice(0, 10);
      if (
        !query.filters.publishedFrom &&
        !query.filters.publishedUntil &&
        !companyDomains
      )
        body.posted_at_max_age_days = defaultMaxAgeDays;

      const payload = await requestJson(
        "theirstack",
        "https://api.theirstack.com/v1/jobs/search",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + key,
          },
          body: JSON.stringify(body),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "theirstack", "invalid-response");

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.data) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "theirstack", "invalid-response");
          continue;
        }
        const data = item.data;
        const primaryRawUrl = data.final_url ?? data.url ?? data.source_url;
        const url = primaryRawUrl ? publicUrl(primaryRawUrl) : null;
        const title = cleanText(data.job_title);
        if (!url || !title) {
          fail(page, "theirstack", "invalid-response");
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
          provider: "theirstack",
          postingId: String(data.id),
          url: url.href,
          retrievedAt,
          evidence,
        });
        if (data.final_url) {
          const apply = publicUrl(data.final_url);
          if (apply) job.applicationUrl = apply.href;
        }
        const companyName = data.company ?? data.company_object?.name;
        if (companyName && cleanText(companyName)) {
          job.company = cleanText(companyName);
          setFieldState(job, "company", "confirmed");
        }
        const locs = [
          ...(data.locations ?? []).map((l) =>
            cleanText(l.display_name ?? l.name ?? ""),
          ),
          cleanText(data.location ?? ""),
          cleanText(data.country ?? ""),
        ].filter(Boolean);
        if (locs.length) {
          job.locations = [...new Set(locs)];
          setFieldState(job, "locations", "confirmed");
        }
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
        if (data.seniority && cleanText(data.seniority)) {
          job.seniority = cleanText(data.seniority);
          setFieldState(job, "seniority", "confirmed");
        }
        const skills = (data.technology_slugs ?? [])
          .map(cleanText)
          .filter(Boolean);
        if (skills.length) {
          job.requiredSkills = [...new Set(skills)];
          setFieldState(job, "requiredSkills", "confirmed");
        }
        const nativeMin = data.min_salary ?? null;
        const nativeMax = data.max_salary ?? null;
        const usdMin = data.min_annual_salary_usd ?? null;
        const usdMax = data.max_annual_salary_usd ?? null;
        if (
          (nativeMin !== null || nativeMax !== null) &&
          data.salary_currency &&
          (nativeMin === null || nativeMax === null || nativeMin <= nativeMax)
        ) {
          job.salary = {
            min: nativeMin,
            max: nativeMax,
            currency: data.salary_currency,
            period: normalizeSalaryPeriod(data.salary_period),
          };
          setFieldState(job, "salary", "confirmed");
        } else if (
          (usdMin !== null || usdMax !== null) &&
          (usdMin === null || usdMax === null || usdMin <= usdMax)
        ) {
          job.salary = {
            min: usdMin,
            max: usdMax,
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
        const desc = data.description ? plainText(data.description) : "";
        if (desc) job.excerpt = desc.slice(0, 2000) || null;
        enrichOpportunityFromText(job, {
          title,
          text: desc,
          locationText: data.location,
        });
        if (containsSecret(job, key)) {
          fail(page, "theirstack", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      const returned = parsed.data.data.length;
      const total = parsed.data.metadata?.total_results;
      const hasMore =
        returned >= pageLimit &&
        (total === undefined || (pageNum + 1) * pageLimit < total);
      page.nextCursor = hasMore ? String(pageNum + 1) : null;
      return page;
    },
  };
}
