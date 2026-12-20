import { z } from "zod";
import type { JobOpportunity, ProviderSearchResult } from "@workspace/core";
import {
  buildWebOpportunity,
  candidateMatchesPlan,
  classifyCandidate,
  isUrlAllowedByPlan,
  type DiscoveryPlan,
  type WebSearchScope,
} from "./web-discovery.js";
import { cleanText, containsSecret, fail, publicUrl } from "./http.js";

const rowSchema = z.object({
  url: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  markdown: z.string().nullish(),
  metadata: z
    .object({
      title: z.string().nullish(),
      description: z.string().nullish(),
      publishedTime: z.string().nullish(),
    })
    .nullish(),
});

export interface FirecrawlRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
  activePlan: DiscoveryPlan;
  requestedScope?: WebSearchScope;
}

function mapFirecrawlRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: FirecrawlRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = rowSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "firecrawl", "invalid-response");
    return null;
  }
  const data = item.data;
  const url = publicUrl(data.url);
  if (!url || !isUrlAllowedByPlan(url, input.activePlan)) return null;

  const title = cleanText(data.title ?? data.metadata?.title ?? "");
  if (!title) {
    fail(page, "firecrawl", "invalid-response");
    return null;
  }
  const excerptText = cleanText(
    data.markdown ?? data.description ?? data.metadata?.description ?? "",
  );

  const classification = classifyCandidate({
    url,
    title,
    text: excerptText,
  });
  if (!candidateMatchesPlan(classification, input.activePlan)) return null;

  // Preserve page metadata publishedTime strictly as unverified evidence, never as confirmed job publishedAt.
  const extraEvidence =
    data.metadata?.publishedTime && cleanText(data.metadata.publishedTime)
      ? [
          {
            field: "page_published_time",
            excerpt: cleanText(data.metadata.publishedTime),
            status: "unknown" as const,
          },
        ]
      : [];

  const job = buildWebOpportunity({
    provider: "firecrawl",
    url,
    title,
    excerpt: excerptText,
    retrievedAt,
    classification,
    ...(input.requestedScope ? { discoveryScope: input.requestedScope } : {}),
    extraEvidence,
  });
  if (containsSecret(job, key)) {
    fail(page, "firecrawl", "invalid-response");
    return null;
  }
  return job;
}

export function collectFirecrawlRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: FirecrawlRowsInput,
): void {
  for (const raw of rows) {
    const job = mapFirecrawlRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
