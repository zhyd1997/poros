import { z } from "zod";
import {
  jobOpportunitySchema,
  type SearchProvider,
  type ProviderSearchResult,
} from "@workspace/core";

const mockConfig = z.strictObject({ pageSize: z.int().positive().default(2) });
const records = [
  "Frontend Engineer",
  "Platform Engineer",
  "Frontend Developer",
].map((title, index) =>
  jobOpportunitySchema.parse({
    title,
    company: "Mock Company",
    excerpt: null,
    locations: null,
    remoteEligible: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    seniority: null,
    sources: [
      {
        provider: "mock",
        url: "https://example.invalid/jobs/" + index,
        postingId: String(index),
        retrievedAt: "2026-01-01T00:00:00Z",
        evidence: [],
      },
    ],
  }),
);

export function createMockProvider(config: unknown = {}): SearchProvider {
  const { pageSize } = mockConfig.parse(config);
  return {
    id: "mock",
    capabilities: { pagination: true, filters: [] },
    async searchPage(
      query,
      { cursor, limit, signal },
    ): Promise<ProviderSearchResult> {
      signal.throwIfAborted();
      const usage = {
        requests: 0,
        retries: 0,
        modelInvocations: 0,
        inputTokens: null,
        outputTokens: null,
        reportedCost: null,
        estimatedCost: null,
      };
      const offset = cursor === null ? 0 : Number(cursor);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        (cursor !== null && String(offset) !== cursor) ||
        !Number.isSafeInteger(limit) ||
        limit < 1
      ) {
        return {
          opportunities: [],
          nextCursor: null,
          usage,
          errors: [
            {
              provider: "mock",
              code: "invalid-request",
              message: "Invalid cursor or page limit",
              retryable: false,
            },
          ],
        };
      }
      const terms = query.text.toLowerCase().trim().split(/\s+/);
      const matches = records.filter((job) =>
        terms.every((term) => job.title.toLowerCase().includes(term)),
      );
      const page = matches.slice(offset, offset + Math.min(pageSize, limit));
      const end = offset + page.length;
      return {
        opportunities: structuredClone(page),
        nextCursor: end < matches.length ? String(end) : null,
        errors: [],
        usage,
      };
    },
  };
}
