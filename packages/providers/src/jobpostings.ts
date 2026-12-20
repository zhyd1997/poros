import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectJobPostingsRows } from "./jobpostings-map.js";
import {
  buildJobPostingsUrl,
  jobPostingsCursorDecision,
} from "./jobpostings-request.js";
import {
  fail,
  newPage,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  includeDescription: z.boolean().default(false),
  includeAttributed: z.boolean().default(false),
  source: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/i)
    .optional(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  meta: z.object({
    has_more: z.boolean().optional(),
    next_cursor: z.string().nullish(),
  }),
});

export const jobpostingsCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom"],
};

export function createJobPostingsProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid JobPostings configuration");
  const { includeDescription, includeAttributed, source } = parsedConfig.data;

  return {
    id: "jobpostings",
    capabilities: structuredClone(jobpostingsCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "jobpostings", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "jobpostings", "cancelled");

      const key = await resolveApiKey(deps, ["JOBPOSTINGS_API_KEY"]);
      if (!key) return fail(page, "jobpostings", "unauthorized");

      const payload = await requestJson(
        "jobpostings",
        buildJobPostingsUrl({
          query,
          limit: ctx.limit,
          cursor: ctx.cursor,
          includeDescription,
          includeAttributed,
          source,
        }),
        {
          method: "GET",
          headers: { "x-api-key": key },
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "jobpostings", "invalid-response");

      const cursor = jobPostingsCursorDecision(parsed.data.meta);
      if (cursor.contradictory) fail(page, "jobpostings", "invalid-response");

      collectJobPostingsRows(page, parsed.data.data, {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      page.nextCursor = cursor.nextCursor;
      return page;
    },
  };
}
