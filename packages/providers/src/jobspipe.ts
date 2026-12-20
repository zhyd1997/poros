import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectJobsPipeRows } from "./jobspipe-map.js";
import {
  buildJobsPipeBody,
  jobsPipeEndpoint,
  nextJobsPipeCursor,
} from "./jobspipe-request.js";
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
  searchField: z.enum(["title", "description"]).default("title"),
  sandbox: z.boolean().default(false),
});

const envelopeSchema = z.object({
  metadata: z
    .object({
      next_cursor: z.string().min(1).nullish(),
    })
    .optional(),
  data: z.array(z.unknown()),
});

export const jobspipeCapabilities: ProviderCapabilities = {
  pagination: true,
  filters: ["remote", "employmentTypes", "publishedFrom", "publishedUntil"],
};

export function createJobsPipeProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid JobsPipe configuration");
  const { sources, searchField, sandbox } = parsedConfig.data;
  const endpoint = jobsPipeEndpoint(sandbox);

  return {
    id: "jobspipe",
    capabilities: structuredClone(jobspipeCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1 ||
        (ctx.cursor !== null && !ctx.cursor.trim())
      )
        return fail(page, "jobspipe", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "jobspipe", "cancelled");

      let key: string | null = null;
      if (!sandbox) {
        key = await resolveApiKey(deps, ["JOBSPIPE_API_KEY"]);
        if (!key) return fail(page, "jobspipe", "unauthorized");
      }

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (key) headers.Authorization = "Bearer " + key;

      const payload = await requestJson(
        "jobspipe",
        endpoint,
        {
          method: "POST",
          headers,
          body: JSON.stringify(
            buildJobsPipeBody({
              query,
              limit: ctx.limit,
              cursor: ctx.cursor,
              sources,
              searchField,
            }),
          ),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "jobspipe", "invalid-response");

      collectJobsPipeRows(page, parsed.data.data, {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
      });
      page.nextCursor = nextJobsPipeCursor(parsed.data.metadata?.next_cursor);
      return page;
    },
  };
}
