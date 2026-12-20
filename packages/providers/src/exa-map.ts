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

const resultSchema = z.object({
  title: z.string().nullish(),
  url: z.string(),
  publishedDate: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  text: z.string().nullish(),
});

export interface ExaRowsInput {
  key: string;
  retrievedAt: string;
  limit: number;
  activePlan: DiscoveryPlan;
  requestedScope?: WebSearchScope;
}

function mapExaRow(
  page: ProviderSearchResult,
  raw: unknown,
  input: ExaRowsInput,
): JobOpportunity | null {
  const { key, retrievedAt } = input;

  const item = resultSchema.safeParse(raw);
  if (!item.success) {
    fail(page, "exa", "invalid-response");
    return null;
  }
  const {
    url: rawUrl,
    title: rawTitle,
    highlights,
    text,
    publishedDate,
  } = item.data;
  const url = publicUrl(rawUrl);
  if (!url || !isUrlAllowedByPlan(url, input.activePlan)) return null;

  const title = cleanText(rawTitle ?? "");
  const excerpt = cleanText(
    highlights?.length ? highlights.join(" ") : (text ?? ""),
  );
  if (!title) {
    fail(page, "exa", "invalid-response");
    return null;
  }

  // 2. Deterministic candidate classification (no LLM required).
  const classification = classifyCandidate({ url, title, text: excerpt });
  if (!candidateMatchesPlan(classification, input.activePlan)) return null;

  // 3 & 4. Content normalization and conservative opportunity extraction.
  // Preserve page published/indexed date only as source evidence, never as confirmed job publishedAt.
  const extraEvidence =
    publishedDate && cleanText(publishedDate)
      ? [
          {
            field: "indexed_at",
            excerpt: cleanText(publishedDate),
            status: "unknown" as const,
          },
        ]
      : [];
  const job = buildWebOpportunity({
    provider: "exa",
    url,
    title,
    excerpt,
    retrievedAt,
    classification,
    ...(input.requestedScope ? { discoveryScope: input.requestedScope } : {}),
    extraEvidence,
  });
  if (containsSecret(job, key)) {
    fail(page, "exa", "invalid-response");
    return null;
  }
  return job;
}

export function collectExaRows(
  page: ProviderSearchResult,
  rows: unknown[],
  input: ExaRowsInput,
): void {
  for (const raw of rows) {
    const job = mapExaRow(page, raw, input);
    if (!job) continue;
    page.opportunities.push(job);
    if (page.opportunities.length >= input.limit) break;
  }
}
