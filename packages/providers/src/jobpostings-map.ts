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
  normalizeIsoTimestamp,
  normalizeSalaryPeriod,
  opportunity,
  plainText,
  publicUrl,
  setFieldState,
} from "./http.js";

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

export interface JobPostingsRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
}

function applyJobPostingsFields(
  job: JobOpportunity,
  data: z.infer<typeof rowSchema>,
): void {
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
  if (data.location?.remote_scope && cleanText(data.location.remote_scope)) {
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
  applyNormalizedPublishedAt(job, data.posted_at, "confirmed");
  const updated = normalizeIsoTimestamp(data.updated_at);
  if (updated) {
    job.updatedAt = updated.timestamp;
    setFieldState(job, "updatedAt", "confirmed");
  }
  const desc = plainText(data.description ?? data.description_snippet ?? "");
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title: job.title,
    text: desc,
    locationText: data.location?.raw,
  });
}

function mapJobPostingsRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: JobPostingsRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "jobpostings", "invalid-response");
    return null;
  }
  const data = item.data;
  const rawPostingUrl = data.url ?? data.apply_url;
  const url = rawPostingUrl ? publicUrl(rawPostingUrl) : null;
  const title = cleanText(data.title);
  if (!url || !title) {
    fail(page, "jobpostings", "invalid-response");
    return null;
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
  applyJobPostingsFields(job, data);
  if (containsSecret(job, key)) {
    fail(page, "jobpostings", "invalid-response");
    return null;
  }
  return job;
}

export function collectJobPostingsRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: JobPostingsRowsInput,
): void {
  for (const raw of rows) {
    const job = mapJobPostingsRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
