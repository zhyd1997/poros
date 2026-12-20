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
  opportunity,
  plainText,
  publicUrl,
  setFieldState,
} from "./http.js";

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

export interface JobsPipeRowsInput {
  key: string | null;
  retrievedAt: string;
  limit: number;
}

function mapJobsPipeRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: JobsPipeRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "jobspipe", "invalid-response");
    return null;
  }
  const data = item.data;
  const primaryRawUrl = data.final_url ?? data.url;
  const url = primaryRawUrl ? publicUrl(primaryRawUrl) : null;
  const title = cleanText(data.job_title);
  if (!url || !title) {
    fail(page, "jobspipe", "invalid-response");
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
  applyNormalizedPublishedAt(job, data.date_posted, "confirmed");
  const skills = (data.technology_slugs ?? []).map(cleanText).filter(Boolean);
  if (skills.length) {
    job.requiredSkills = [...new Set(skills)];
    setFieldState(job, "requiredSkills", "confirmed");
  }
  const desc = data.description ? plainText(data.description) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: desc,
    locationText: data.location,
  });
  if (key && containsSecret(job, key)) {
    fail(page, "jobspipe", "invalid-response");
    return null;
  }
  return job;
}

export function collectJobsPipeRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: JobsPipeRowsInput,
): void {
  for (const raw of rows) {
    const job = mapJobsPipeRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
