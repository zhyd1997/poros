import type { ProviderCapabilities, SearchProvider } from "@workspace/core";
import { z } from "zod";
import { collectFirecrawlRows } from "./firecrawl-map.js";
import { buildFirecrawlSearchBody } from "./firecrawl-request.js";
import {
  fail,
  newPage,
  requestJson,
  resolveApiKey,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  buildFirecrawlQuery,
  domainPatternSchema,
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

      const payload = await requestJson(
        "firecrawl",
        "https://api.firecrawl.dev/v2/search",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + key,
          },
          body: JSON.stringify(
            buildFirecrawlSearchBody({
              queryText: query.text,
              activePlan,
              limit: Math.min(ctx.limit, cfg.maxResultsPerQuery ?? 100, 100),
              tbs: cfg.tbs,
              country: cfg.country,
              location: cfg.location,
              ignoreInvalidURLs: cfg.ignoreInvalidURLs,
              contentMode: cfg.contentMode,
            }),
          ),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success || !parsed.data.success)
        return fail(page, "firecrawl", "invalid-response");

      collectFirecrawlRows(page, parsed.data.data?.web ?? [], {
        key,
        retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
        limit: ctx.limit,
        activePlan,
        requestedScope,
      });

      return page;
    },
  };
}
