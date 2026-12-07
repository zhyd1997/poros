import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import {
  cleanText,
  containsSecret,
  fail,
  newPage,
  publicUrl,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  buildFirecrawlQuery,
  buildWebOpportunity,
  candidateMatchesPlan,
  classifyCandidate,
  domainPatternSchema,
  isUrlAllowedByPlan,
  planWebDiscoveryExecution,
  resolveDiscoveryPlan,
  resolvePerScopeDiscoveryPlans,
  webSearchScopeSchema,
  webSearchScopeStrategySchema,
  type WebSearchScope,
} from "./web-discovery.js";

const firecrawlConfigSchema = z.strictObject({
  scopeStrategy: webSearchScopeStrategySchema.default("combined"),
  scopes: z.array(webSearchScopeSchema).min(1).optional(),
  includeDomains: z.array(domainPatternSchema).min(1).max(20).optional(),
  excludeDomains: z.array(domainPatternSchema).min(1).max(20).optional(),
  maxResultsPerQuery: z.int().min(1).max(100).optional(),
  contentMode: z.enum(["snippet", "markdown"]).default("snippet"),
  tbs: z
    .string()
    .regex(
      /^(?:qdr:[hdwmy]|sbd:1,qdr:[hdwmy]|cdr:1,cd_min:[0-9/]+,cd_max:[0-9/]+)$/,
    )
    .optional(),
  country: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .optional(),
  location: z.string().trim().min(1).max(128).optional(),
  ignoreInvalidURLs: z.boolean().optional(),
  includeUncertainCandidates: z.boolean().default(false),
});

export type FirecrawlProviderConfig = z.input<typeof firecrawlConfigSchema>;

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
      publishedTime: z.string().nullish(),
    })
    .nullish(),
});

export const firecrawlCapabilities: ProviderCapabilities = {
  pagination: false,
  filters: [],
};

export function createFirecrawlProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = firecrawlConfigSchema.safeParse(config);
  if (!parsedConfig.success)
    throw new TypeError("Invalid Firecrawl configuration");
  const cfg = parsedConfig.data;
  const planInput = {
    scopes: cfg.scopes,
    includeDomains: cfg.includeDomains,
    excludeDomains: cfg.excludeDomains,
    includeUncertainCandidates: cfg.includeUncertainCandidates,
  };
  const combinedPlan = resolveDiscoveryPlan(planInput);
  const perScopePlans =
    cfg.scopeStrategy === "per-scope"
      ? resolvePerScopeDiscoveryPlans(planInput).scopePlans
      : new Map<WebSearchScope, typeof combinedPlan>();

  return {
    id: "firecrawl",
    capabilities: structuredClone(firecrawlCapabilities),
    planExecution({ queries, maxUnits }) {
      return planWebDiscoveryExecution({
        strategy: cfg.scopeStrategy,
        combinedPlan,
        scopePlans: perScopePlans,
        queries,
        maxUnits,
        formatEffectiveQuery: (q, p) => buildFirecrawlQuery(q, p, 500),
      });
    },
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

      const requestedScope =
        cfg.scopeStrategy === "per-scope" &&
        ctx.unit?.group &&
        perScopePlans.has(ctx.unit.group as WebSearchScope)
          ? (ctx.unit.group as WebSearchScope)
          : undefined;
      const activePlan = requestedScope
        ? perScopePlans.get(requestedScope)!
        : combinedPlan;

      // Firecrawl /v2/search uses documented query operators (`site:`, `-site:`),
      // `limit`, `sources`, optional `tbs`/`country`/`location`, and `scrapeOptions`.
      const limit = Math.min(ctx.limit, cfg.maxResultsPerQuery ?? 100, 100);
      const body: Record<string, unknown> = {
        query: buildFirecrawlQuery(query.text, activePlan, 500),
        limit,
        sources: [{ type: "web" }],
      };
      if (cfg.tbs) body.tbs = cfg.tbs;
      if (cfg.country) body.country = cfg.country;
      if (cfg.location) body.location = cfg.location;
      if (cfg.ignoreInvalidURLs !== undefined) {
        body.ignoreInvalidURLs = cfg.ignoreInvalidURLs;
      }
      if (cfg.contentMode === "markdown") {
        body.scrapeOptions = {
          formats: ["markdown"],
          onlyMainContent: true,
        };
      }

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
        if (!url || !isUrlAllowedByPlan(url, activePlan)) continue;

        const title = cleanText(data.title ?? data.metadata?.title ?? "");
        if (!title) {
          fail(page, "firecrawl", "invalid-response");
          continue;
        }
        const excerptText = cleanText(
          data.markdown ?? data.description ?? data.metadata?.description ?? "",
        );

        const classification = classifyCandidate({
          url,
          title,
          text: excerptText,
        });
        if (!candidateMatchesPlan(classification, activePlan)) continue;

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
          ...(requestedScope ? { discoveryScope: requestedScope } : {}),
          extraEvidence,
        });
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
