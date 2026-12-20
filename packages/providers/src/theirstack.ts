import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectTheirStackRows } from "./theirstack-map.js";
import {
  buildTheirStackBody,
  nextTheirStackCursor,
  parseTheirStackPage,
} from "./theirstack-request.js";
import {
  fail,
  newPage,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  defaultMaxAgeDays: z.int().min(1).max(365).default(30),
  countryCodes: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .min(1)
    .optional(),
  companyDomains: z
    .array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i))
    .min(1)
    .max(49)
    .optional(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  metadata: z
    .object({
      total_results: z.int().nonnegative().optional(),
      truncated_results: z.int().nonnegative().optional(),
    })
    .optional(),
});

export const theirstackCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom", "publishedUntil"],
};

export function createTheirStackProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid TheirStack configuration");
  const { defaultMaxAgeDays, countryCodes, companyDomains } = parsedConfig.data;

  return {
    id: "theirstack",
    capabilities: structuredClone(theirstackCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      const pageNum = parseTheirStackPage(ctx.cursor);
      if (!Number.isSafeInteger(ctx.limit) || ctx.limit < 1 || pageNum === null)
        return fail(page, "theirstack", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "theirstack", "cancelled");

      const key = await resolveApiKey(deps, ["THEIRSTACK_API_KEY"]);
      if (!key) return fail(page, "theirstack", "unauthorized");

      const pageLimit = Math.min(ctx.limit, 500);
      const body = buildTheirStackBody({
        query,
        pageNum,
        pageLimit,
        defaultMaxAgeDays,
        countryCodes,
        companyDomains,
      });
      if (!body) return fail(page, "theirstack", "invalid-request");

      const payload = await requestJson(
        "theirstack",
        "https://api.theirstack.com/v1/jobs/search",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + key,
          },
          body: JSON.stringify(body),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "theirstack", "invalid-response");

      collectTheirStackRows(page, parsed.data.data, {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      page.nextCursor = nextTheirStackCursor({
        returned: parsed.data.data.length,
        pageNum,
        pageLimit,
        total: parsed.data.metadata?.total_results,
      });
      return page;
    },
  };
}
