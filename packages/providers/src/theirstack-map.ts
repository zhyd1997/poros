import { z } from "zod";
import type { JobOpportunity, ProviderSearchResult } from "@workspace/core";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
  cleanText,
  containsSecret,
  fail,
  normalizeEmploymentType,
  normalizeSalaryPeriod,
  opportunity,
  plainText,
  publicUrl,
  setFieldState,
  type PorosEmploymentType,
} from "./http.js";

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

export interface TheirStackRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
}

function applyTheirStackFields(
  job: JobOpportunity,
  data: z.infer<typeof rowSchema>,
): void {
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
  const skills = (data.technology_slugs ?? []).map(cleanText).filter(Boolean);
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
  applyNormalizedPublishedAt(job, data.date_posted, "confirmed");
  const desc = data.description ? plainText(data.description) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title: job.title,
    text: desc,
    locationText: data.location,
  });
}

function mapTheirStackRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: TheirStackRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "theirstack", "invalid-response");
    return null;
  }
  const data = item.data;
  const primaryRawUrl = data.final_url ?? data.url ?? data.source_url;
  const url = primaryRawUrl ? publicUrl(primaryRawUrl) : null;
  const title = cleanText(data.job_title);
  if (!url || !title) {
    fail(page, "theirstack", "invalid-response");
    return null;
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
  applyTheirStackFields(job, data);
  if (containsSecret(job, key)) {
    fail(page, "theirstack", "invalid-response");
    return null;
  }
  return job;
}

export function collectTheirStackRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: TheirStackRowsInput,
): void {
  for (const raw of rows) {
    const job = mapTheirStackRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
