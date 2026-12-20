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

export interface JoboRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
}

function applyJoboFields(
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
  applyNormalizedPublishedAt(job, data.date_posted, "confirmed");
  const updated = normalizeIsoTimestamp(data.updated_at);
  if (updated) {
    job.updatedAt = updated.timestamp;
    setFieldState(job, "updatedAt", "confirmed");
  }
  const desc = plainText(data.description ?? data.summary ?? "");
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title: job.title,
    text: desc,
    locationText: locs[0],
  });
}

function mapJoboRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: JoboRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "jobo", "invalid-response");
    return null;
  }
  const data = item.data;
  const url = publicUrl(data.listing_url);
  const title = cleanText(data.title);
  if (!url || !title) {
    fail(page, "jobo", "invalid-response");
    return null;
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
  applyJoboFields(job, data);
  if (containsSecret(job, key)) {
    fail(page, "jobo", "invalid-response");
    return null;
  }
  return job;
}

export function collectJoboRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: JoboRowsInput,
): void {
  for (const raw of rows) {
    const job = mapJoboRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
