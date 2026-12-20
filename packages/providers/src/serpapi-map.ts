import { z } from "zod";
import type { JobOpportunity, ProviderSearchResult } from "@workspace/core";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  cleanText,
  containsSecret,
  fail,
  normalizeEmploymentType,
  opportunity,
  publicUrl,
  setFieldState,
} from "./http.js";

const rowSchema = z.object({
  job_id: z.string().min(1).nullish(),
  title: z.string(),
  company_name: z.string().nullish(),
  location: z.string().nullish(),
  via: z.string().nullish(),
  share_link: z.string().nullish(),
  description: z.string().nullish(),
  detected_extensions: z
    .object({
      posted_at: z.string().nullish(),
      schedule_type: z.string().nullish(),
      work_from_home: z.boolean().nullish(),
      salary: z.string().nullish(),
    })
    .nullish(),
  apply_options: z
    .array(
      z.object({
        title: z.string().nullish(),
        link: z.string().nullish(),
      }),
    )
    .nullish(),
});

export interface SerpApiRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
}

function mapSerpApiRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: SerpApiRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "serpapi", "invalid-response");
    return null;
  }
  const data = item.data;
  const firstApplyRaw = data.apply_options?.find((opt) =>
    opt.link ? publicUrl(opt.link) !== null : false,
  )?.link;
  const primaryUrl =
    (firstApplyRaw ? publicUrl(firstApplyRaw) : null) ??
    (data.share_link ? publicUrl(data.share_link) : null);
  const title = cleanText(data.title);
  if (!primaryUrl || !title) {
    fail(page, "serpapi", "invalid-response");
    return null;
  }
  const evidence: {
    field: string;
    excerpt: string;
    status?: "confirmed" | "inferred" | "unknown" | "conflicting";
  }[] = [];
  if (data.via && cleanText(data.via)) {
    evidence.push({
      field: "via",
      excerpt: cleanText(data.via),
      status: "confirmed",
    });
  }
  // Google Jobs returns relative strings like "2 days ago"; keep as evidence rather than fabricating exact ISO timestamps.
  if (data.detected_extensions?.posted_at) {
    const postedText = cleanText(data.detected_extensions.posted_at);
    if (postedText) {
      evidence.push({
        field: "relative_posted_at",
        excerpt: postedText,
        status: "inferred",
      });
    }
  }
  const job = opportunity(title, {
    provider: "serpapi",
    postingId: data.job_id ? cleanText(data.job_id) : null,
    url: primaryUrl.href,
    retrievedAt,
    evidence,
  });
  if (firstApplyRaw) {
    const apply = publicUrl(firstApplyRaw);
    if (apply) job.applicationUrl = apply.href;
  }
  if (data.company_name && cleanText(data.company_name)) {
    job.company = cleanText(data.company_name);
    setFieldState(job, "company", "confirmed");
  }
  if (data.location && cleanText(data.location)) {
    job.locations = [cleanText(data.location)];
    setFieldState(job, "locations", "confirmed");
  }
  if (data.detected_extensions?.work_from_home === true) {
    job.remoteEligible = true;
    setFieldState(job, "remoteEligible", "confirmed");
  }
  const emp = normalizeEmploymentType(data.detected_extensions?.schedule_type);
  if (emp) {
    job.employmentTypes = [emp];
    setFieldState(job, "employmentTypes", "confirmed");
  }
  const desc = data.description ? cleanText(data.description) : "";
  applyDescriptionContent(job, desc);
  enrichOpportunityFromText(job, {
    title,
    text: [desc, data.detected_extensions?.salary ?? ""].join(" "),
    locationText: data.location,
  });
  if (containsSecret(job, key)) {
    fail(page, "serpapi", "invalid-response");
    return null;
  }
  return job;
}

export function collectSerpApiRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: SerpApiRowsInput,
): void {
  for (const raw of rows) {
    const job = mapSerpApiRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
