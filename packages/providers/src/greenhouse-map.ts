import type { JobOpportunity, ProviderSearchResult } from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  applyDescriptionContent,
  applyNormalizedPublishedAt,
  cleanText,
  fail,
  opportunity,
  plainText,
  publicUrl,
  setFieldState,
} from "./http.js";

const row = z.object({
  id: z.int().positive(),
  internal_job_id: z.int().positive().nullable(),
  title: z.string(),
  company_name: z.string().nullish(),
  absolute_url: z.string(),
  location: z.object({ name: z.string() }).nullish(),
  language: z.string().nullish(),
  content: z.string().nullish(),
  first_published: z.iso.datetime({ offset: true }).nullish(),
  updated_at: z.iso.datetime({ offset: true }).nullish(),
});

export interface GreenhouseRowsInput {
  board: string;
  afterId: number;
  terms: string[];
  retrievedAt: string;
  limit: number;
}

function mapGreenhouseRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: GreenhouseRowsInput,
): { id: number; job: JobOpportunity } | null {
  const item = row.safeParse(raw);
  if (!item.success) {
    fail(page, "greenhouse", "invalid-response");
    return null;
  }
  const data = item.data;
  if (data.internal_job_id === null || data.id <= input.afterId) return null;
  const url = publicUrl(data.absolute_url);
  const title = cleanText(data.title);
  if (!url || !title) {
    fail(page, "greenhouse", "invalid-response");
    return null;
  }
  const content = plainText(data.content ?? "");
  const location = cleanText(data.location?.name ?? "");
  const text = [title, content, location].join(" ").toLowerCase();
  if (!input.terms.every((term) => text.includes(term))) return null;
  const evidence = data.updated_at
    ? [
        {
          field: "updated_at",
          excerpt: data.updated_at,
          status: "confirmed" as const,
        },
      ]
    : [];
  const job = opportunity(title, {
    provider: "greenhouse",
    postingId: input.board + ":" + data.id,
    url: url.href,
    retrievedAt: input.retrievedAt,
    evidence,
  });
  applyDescriptionContent(job, content);
  if (data.company_name && cleanText(data.company_name)) {
    job.company = cleanText(data.company_name);
    setFieldState(job, "company", "confirmed");
  }
  if (location) {
    job.locations = [location];
    setFieldState(job, "locations", "confirmed");
  }
  if (data.language && cleanText(data.language)) {
    job.language = cleanText(data.language);
    setFieldState(job, "language", "confirmed");
  }
  if (data.first_published) {
    applyNormalizedPublishedAt(job, data.first_published, "confirmed");
    job.sources[0]!.evidence.push({
      field: "publishedAt",
      excerpt: data.first_published,
      status: "confirmed",
    });
  }
  if (data.updated_at) {
    job.updatedAt = data.updated_at;
    setFieldState(job, "updatedAt", "confirmed");
  }
  enrichOpportunityFromText(job, {
    title,
    text: content,
    locationText: location,
  });
  return { id: data.id, job };
}

export function collectGreenhouseRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: GreenhouseRowsInput,
): void {
  const matches = [];
  for (const raw of rows) {
    const mapped = mapGreenhouseRow(page, raw, input);
    if (mapped) matches.push(mapped);
  }
  matches.sort((a, b) => a.id - b.id);
  const batch = matches.slice(0, input.limit);
  page.opportunities = batch.map((item) => item.job);
  if (matches.length > batch.length)
    page.nextCursor = input.board + ":" + batch[batch.length - 1]!.id;
}
