import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { enrichOpportunityFromText } from "./extract.js";
import {
  cleanText,
  containsSecret,
  fail,
  newPage,
  opportunity,
  publicUrl,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";

const defaultGreenhouseHosts = [
  "boards.greenhouse.io",
  "job-boards.greenhouse.io",
];
const defaultDomains = [
  ...defaultGreenhouseHosts,
  "jobs.lever.co",
  "jobs.ashbyhq.com",
];

const configSchema = z.strictObject({
  includeDomains: z
    .array(z.string().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/i))
    .min(1)
    .max(20)
    .optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  location: z.string().trim().min(1).max(128).optional(),
});

const envelopeSchema = z.object({
  success: z.boolean(),
  data: z
    .object({
      web: z.array(z.unknown()).optional(),
    })
    .optional(),
  creditsUsed: z.number().nonnegative().optional(),
});

const rowSchema = z.object({
  url: z.string(),
  title: z.string().nullish(),
  description: z.string().nullish(),
  markdown: z.string().nullish(),
  metadata: z
    .object({
      title: z.string().nullish(),
      description: z.string().nullish(),
    })
    .nullish(),
});

function isDefaultAtsPosting(url: URL) {
  if (defaultGreenhouseHosts.includes(url.hostname))
    return /^\/[\w-]+\/jobs\/\d+\/?$/.test(url.pathname);
  return (
    defaultDomains.includes(url.hostname) &&
    /^\/[\w-]+\/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/?$/i.test(
      url.pathname,
    )
  );
}

export const firecrawlCapabilities: ProviderCapabilities = {
  pagination: false,
  filters: [],
};

export function createFirecrawlProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = configSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid Firecrawl configuration");
  const { includeDomains, country, location } = parsedConfig.data;
  const domains = includeDomains ?? defaultDomains;
  const restrictToAtsPaths = includeDomains === undefined;

  return {
    id: "firecrawl",
    capabilities: structuredClone(firecrawlCapabilities),
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        ctx.cursor !== null ||
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1
      )
        return fail(page, "firecrawl", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "firecrawl", "cancelled");

      const key = await resolveApiKey(deps, ["FIRECRAWL_API_KEY"]);
      if (!key) return fail(page, "firecrawl", "unauthorized");

      const body: Record<string, unknown> = {
        query: query.text.slice(0, 500),
        limit: Math.min(ctx.limit, 100),
        sources: [{ type: "web" }],
        includeDomains: domains,
        highlights: true,
      };
      if (country) body.country = country;
      if (location) body.location = location;

      const payload = await requestJson(
        "firecrawl",
        "https://api.firecrawl.dev/v2/search",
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
      if (!parsed.success || !parsed.data.success)
        return fail(page, "firecrawl", "invalid-response");

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.data?.web ?? []) {
        const item = rowSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "firecrawl", "invalid-response");
          continue;
        }
        const data = item.data;
        const url = publicUrl(data.url);
        if (!url) continue;
        if (restrictToAtsPaths && !isDefaultAtsPosting(url)) continue;
        const title = cleanText(data.title ?? data.metadata?.title ?? "");
        if (!title) {
          fail(page, "firecrawl", "invalid-response");
          continue;
        }
        const excerptText = cleanText(
          data.description ?? data.metadata?.description ?? data.markdown ?? "",
        );
        const job = opportunity(title, {
          provider: "firecrawl",
          postingId: url.origin + url.pathname.replace(/\/$/, ""),
          url: url.href,
          retrievedAt,
          evidence: [],
        });
        job.excerpt = excerptText.slice(0, 2000) || null;
        enrichOpportunityFromText(job, { title, text: excerptText });
        if (containsSecret(job, key)) {
          fail(page, "firecrawl", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }

      return page;
    },
  };
}
