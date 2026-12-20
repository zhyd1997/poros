import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectJoboRows } from "./jobo-map.js";
import {
  buildJoboBody,
  nextJoboCursor,
  parseJoboPage,
} from "./jobo-request.js";
import {
  fail,
  newPage,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  sources: z
    .array(z.string().regex(/^[a-z0-9_-]{1,64}$/i))
    .min(1)
    .optional(),
  sort: z.enum(["relevance", "date_posted", "discovered"]).default("relevance"),
});

const envelopeSchema = z.object({
  jobs: z.array(z.unknown()),
  total: z.int().nonnegative().optional(),
});

export const joboCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: [
    "remote",
    "employmentTypes",
    "language",
    "publishedFrom",
    "publishedUntil",
  ],
};

export function createJoboProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success) throw new TypeError("Invalid Jobo configuration");
  const { sources, sort } = parsedConfig.data;

  return {
    id: "jobo",
    capabilities: structuredClone(joboCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      const pageNum = parseJoboPage(ctx.cursor);
      if (!Number.isSafeInteger(ctx.limit) || ctx.limit < 1 || pageNum === null)
        return fail(page, "jobo", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "jobo", "cancelled");

      const key = await resolveApiKey(deps, ["JOBO_API_KEY"]);
      if (!key) return fail(page, "jobo", "unauthorized");

      const pageSize = Math.min(ctx.limit, 100);
      const payload = await requestJson(
        "jobo",
        "https://connect.jobo.world/api/jobs/search",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Api-Key": key,
          },
          body: JSON.stringify(
            buildJoboBody({ query, pageNum, pageSize, sources, sort }),
          ),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "jobo", "invalid-response");

      collectJoboRows(page, parsed.data.jobs, {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      page.nextCursor = nextJoboCursor({
        returned: parsed.data.jobs.length,
        pageNum,
        pageSize,
        total: parsed.data.total,
      });
      return page;
    },
  };
}
