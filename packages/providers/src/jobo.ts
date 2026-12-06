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
  company: z
    .object({
      name: z.string(),
    })
    .nullish(),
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
        .object({
          skills: z.array(z.object({ name: z.string() })).nullish(),
        })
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

export function createJoboProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) throw new TypeError("Invalid Jobo configuration");
  const { sources, sort } = parsedConfig.data;

  return {
    id: "jobo",
    capabilities: structuredClone(joboCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      const pageNum = ctx.cursor === null ? 1 : Number(ctx.cursor);
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        !Number.isSafeInteger(pageNum) ||
        pageNum < 1 ||
        (ctx.cursor !== null && String(pageNum) !== ctx.cursor)
      )
        return fail(page, "jobo", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "jobo", "cancelled");

      const key = await resolveApiKey(deps, ["JOBO_API_KEY"]);
      if (!key) return fail(page, "jobo", "unauthorized");

      const pageSize = Math.min(ctx.limit, 100);
      const body: Record<string, unknown> = {
        queries: [query.text],
        page: pageNum,
        page_size: pageSize,
        sort,
      };
      if (sources) body.sources = sources;
      if (query.filters.remote === true) body.work_models = ["remote"];
      else if (query.filters.remote === false)
        body.work_models = ["onsite", "hybrid"];
      if (query.filters.employmentTypes?.length) {
        const mapped = query.filters.employmentTypes.map(
          (t) => UPSTREAM_EMPLOYMENT[t],
        );
        if (mapped.every((v): v is string => v !== undefined))
          body.employment_types = mapped;
      }
      if (query.filters.language && /^[a-z]{2}$/i.test(query.filters.language))
        body.languages = [query.filters.language.toLowerCase()];
      if (query.filters.publishedFrom)
        body.posted_after = query.filters.publishedFrom;
      if (query.filters.publishedUntil)
        body.posted_before = query.filters.publishedUntil;

      const payload = await requestJson(
        "jobo",
        "https://connect.jobo.world/api/jobs/search",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Api-Key": key,
          },
          body: JSON.stringify(body),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "jobo", "invalid-response");

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.jobs) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "jobo", "invalid-response");
          continue;
        }
        const data = item.data;
        const url = publicUrl(data.listing_url);
        const title = cleanText(data.title);
        if (!url || !title) {
          fail(page, "jobo", "invalid-response");
          continue;
        }
        const evidence: {
          field: string;
          excerpt: string;
          status?: "confirmed" | "inferred" | "unknown" | "conflicting";
        }[] = [];
        if (data.created_at && cleanText(data.created_at)) {
          evidence.push({
            field: "indexed_at",
            excerpt: cleanText(data.created_at),
            status: "confirmed",
          });
        }
        if (data.source && cleanText(data.source)) {
          evidence.push({
            field: "upstream_source",
            excerpt: cleanText(data.source),
            status: "confirmed",
          });
        }
        const job = opportunity(title, {
          provider: "jobo",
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
        const locs = (data.locations ?? [])
          .map((loc) =>
            cleanText(
              loc.location ??
                [loc.city, loc.region, loc.country].filter(Boolean).join(", "),
            ),
          )
          .filter(Boolean);
        if (locs.length) {
          job.locations = [...new Set(locs)];
          setFieldState(job, "locations", "confirmed");
        }
        if (data.workplace_type) {
          const wp = cleanText(data.workplace_type).toLowerCase();
          if (wp === "remote") {
            job.remoteEligible = true;
            setFieldState(job, "remoteEligible", "confirmed");
          } else if (wp === "hybrid" || wp === "on-site" || wp === "onsite") {
            job.remoteEligible = false;
            setFieldState(job, "remoteEligible", "confirmed");
          }
        }
        const emp = normalizeEmploymentType(data.employment_type);
        if (emp) {
          job.employmentTypes = [emp];
          setFieldState(job, "employmentTypes", "confirmed");
        }
        if (data.experience_level && cleanText(data.experience_level)) {
          job.seniority = cleanText(data.experience_level);
          setFieldState(job, "seniority", "confirmed");
        }
        if (data.language && cleanText(data.language)) {
          job.language = cleanText(data.language);
          setFieldState(job, "language", "confirmed");
        }
        if (data.compensation) {
          const min = data.compensation.min ?? null;
          const max = data.compensation.max ?? null;
          if (
            (min !== null || max !== null) &&
            (min === null || max === null || min <= max)
          ) {
            job.salary = {
              min,
              max,
              currency: data.compensation.currency ?? null,
              period: normalizeSalaryPeriod(data.compensation.period),
            };
            setFieldState(job, "salary", "confirmed");
          }
        }
        const skills = (data.qualifications?.must_have?.skills ?? [])
          .map((s) => cleanText(s.name))
          .filter(Boolean);
        if (skills.length) {
          job.requiredSkills = [...new Set(skills)];
          setFieldState(job, "requiredSkills", "confirmed");
        }
        if (data.is_h1b_sponsor === true) {
          job.visaSponsorship = true;
          setFieldState(job, "visaSponsorship", "confirmed");
          job.sources[0]!.evidence.push({
            field: "visaSponsorship",
            excerpt: "is_h1b_sponsor=true",
            status: "confirmed",
          });
        } else if (data.is_h1b_sponsor === false) {
          // H-1B specifically is false; do not claim zero sponsorship globally outside US.
          job.sources[0]!.evidence.push({
            field: "is_h1b_sponsor",
            excerpt: "false",
            status: "confirmed",
          });
        }
        const posted = normalizeIsoTimestamp(data.date_posted);
        if (posted) {
          job.publishedAt = posted.timestamp;
          setFieldState(job, "publishedAt", "confirmed");
        }
        const updated = normalizeIsoTimestamp(data.updated_at);
        if (updated) {
          job.updatedAt = updated.timestamp;
          setFieldState(job, "updatedAt", "confirmed");
        }
        const desc = plainText(data.description ?? data.summary ?? "");
        if (desc) job.excerpt = desc.slice(0, 2000) || null;
        enrichOpportunityFromText(job, {
          title,
          text: desc,
          locationText: locs[0],
        });
        if (containsSecret(job, key)) {
          fail(page, "jobo", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      const returned = parsed.data.jobs.length;
      const total = parsed.data.total;
      const hasMore =
        returned >= pageSize &&
        pageNum * pageSize < 100_000 &&
        (total === undefined || pageNum * pageSize < total);
      page.nextCursor = hasMore ? String(pageNum + 1) : null;
      return page;
    },
  };
}
