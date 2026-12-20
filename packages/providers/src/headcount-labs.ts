import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectHeadcountLabsRows } from "./headcount-labs-map.js";
import {
  buildHeadcountLabsUrl,
  nextHeadcountLabsCursor,
} from "./headcount-labs-request.js";
import {
  fail,
  newPage,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

const configSchema = z.strictObject({
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  source: z
    .string()
    .regex(/^[a-z0-9_-]{1,64}$/i)
    .optional(),
});

const envelopeSchema = z.object({
  data: z.array(z.unknown()),
  next_cursor: z.string().nullish(),
});

export const headcountLabsCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "publishedFrom", "publishedUntil"],
};

export function createHeadcountLabsProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid Headcount Labs configuration");
  const { country, source } = parsedConfig.data;

  return {
    id: "headcount-labs",
    capabilities: structuredClone(headcountLabsCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "headcount-labs", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "headcount-labs", "cancelled");

      const key = await resolveApiKey(deps, ["HEADCOUNTLABS_API_KEY"]);
      if (!key) return fail(page, "headcount-labs", "unauthorized");

      const payload = await requestJson(
        "headcount-labs",
        buildHeadcountLabsUrl({
          query,
          limit: ctx.limit,
          cursor: ctx.cursor,
          country,
          source,
        }),
        {
          method: "GET",
          headers: { Authorization: "Bearer " + key },
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success)
        return fail(page, "headcount-labs", "invalid-response");

      collectHeadcountLabsRows(page, parsed.data.data, {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      page.nextCursor = nextHeadcountLabsCursor(parsed.data.next_cursor);
      return page;
    },
  };
}
