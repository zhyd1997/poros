import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectSerpApiRows } from "./serpapi-map.js";
import {
  buildSerpApiUrl,
  nextSerpApiCursor,
  serpApiEmptyResultError,
} from "./serpapi-request.js";
import {
  fail,
  newPage,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  gl: z
    .string()
    .regex(/^[a-z]{2}$/i)
    .optional(),
  hl: z
    .string()
    .regex(/^[a-z]{2}(?:-[a-z0-9]{2,4})?$/i)
    .optional(),
  location: z.string().trim().min(1).max(128).optional(),
  googleDomain: z
    .string()
    .regex(/^google\.[a-z.]{2,12}$/i)
    .optional(),
});

const envelopeSchema = z.object({
  error: z.string().optional(),
  jobs_results: z.array(z.unknown()).optional(),
  serpapi_pagination: z
    .object({
      next_page_token: z.string().min(1).nullish(),
    })
    .optional(),
});

export const serpapiCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["language"],
};

export function createSerpApiProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid SerpApi configuration");
  const { gl, hl, location, googleDomain } = parsedConfig.data;

  return {
    id: "serpapi",
    capabilities: structuredClone(serpapiCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "serpapi", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "serpapi", "cancelled");

      const key = await resolveApiKey(deps, ["SERPAPI_API_KEY", "SERPAPI_KEY"]);
      if (!key) return fail(page, "serpapi", "unauthorized");

      const payload = await requestJson(
        "serpapi",
        buildSerpApiUrl({
          query,
          cursor: ctx.cursor,
          key,
          gl,
          hl,
          location,
          googleDomain,
        }),
        { method: "GET" },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "serpapi", "invalid-response");
      if (parsed.data.error && !parsed.data.jobs_results?.length) {
        // Empty Google Jobs responses can include an informational error string; treat missing results safely.
        if (serpApiEmptyResultError(parsed.data.error)) return page;
        return fail(page, "serpapi", "unavailable", false);
      }

      collectSerpApiRows(page, parsed.data.jobs_results ?? [], {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      page.nextCursor = nextSerpApiCursor(
        parsed.data.serpapi_pagination?.next_page_token,
        key,
      );
      return page;
    },
  };
}
