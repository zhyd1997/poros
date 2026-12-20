import type {
  ProviderCapabilities,
  ProviderContext,
  ProviderSearchResult,
  SearchProvider,
  SearchQuery,
} from "@workspace/core";
import { z } from "zod";
import {
  cleanText,
  fail,
  newPage,
  publicUrl,
  requestJson,
  type ProviderRuntimeDependencies,
} from "./http.js";
import {
  appendSafeOpportunity,
  prepareKeyedSearch,
  type EvidenceItem,
} from "./http/mapping.js";
import {
  buildFirecrawlQuery,
  buildWebOpportunity,
  candidateMatchesPlan,
  classifyCandidate,
  domainPatternSchema,
  isUrlAllowedByPlan,
  planWebDiscoveryExecution,
  webSearchScopeSchema,
  webSearchScopeStrategySchema,
  type DiscoveryPlan,
  type WebSearchScope,
} from "./web-discovery.js";
import {
  initScopePlans,
  resolveActiveDiscoveryPlan,
} from "./web-discovery/plans.js";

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
type ParsedFirecrawlConfig = z.infer<typeof firecrawlConfigSchema>;

const envelopeSchema = z.object({
  success: z.boolean(),
  data: z.object({ web: z.array(z.unknown()).optional() }).optional(),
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

function buildFirecrawlBody(
  cfg: ParsedFirecrawlConfig,
  queryText: string,
  activePlan: DiscoveryPlan,
  limit: number,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: buildFirecrawlQuery(queryText, activePlan, 500),
    limit: Math.min(limit, cfg.maxResultsPerQuery ?? 100, 100),
    sources: [{ type: "web" }],
  };
  if (cfg.tbs) body.tbs = cfg.tbs;
  if (cfg.country) body.country = cfg.country;
  if (cfg.location) body.location = cfg.location;
  if (cfg.ignoreInvalidURLs !== undefined) {
    body.ignoreInvalidURLs = cfg.ignoreInvalidURLs;
  }
  if (cfg.contentMode === "markdown") {
    body.scrapeOptions = { formats: ["markdown"], onlyMainContent: true };
  }
  return body;
}

function mapSingleFirecrawlRow(
  raw: unknown,
  activePlan: DiscoveryPlan,
  requestedScope: WebSearchScope | undefined,
  retrievedAt: string,
):
  | { invalid: true }
  | { skip: true }
  | { job: ReturnType<typeof buildWebOpportunity> } {
  const item = rowSchema.safeParse(raw);
  if (!item.success) return { invalid: true };
  const data = item.data;
  const url = publicUrl(data.url);
  if (!url || !isUrlAllowedByPlan(url, activePlan)) return { skip: true };
  const title = cleanText(data.title ?? data.metadata?.title ?? "");
  if (!title) return { invalid: true };
  const excerpt = cleanText(
    data.markdown ?? data.description ?? data.metadata?.description ?? "",
  );
  const classification = classifyCandidate({ url, title, text: excerpt });
  if (!candidateMatchesPlan(classification, activePlan)) return { skip: true };
  const extraEvidence: EvidenceItem[] =
    data.metadata?.publishedTime && cleanText(data.metadata.publishedTime)
      ? [
          {
            field: "page_published_time",
            excerpt: cleanText(data.metadata.publishedTime),
            status: "unknown",
          },
        ]
      : [];
  return {
    job: buildWebOpportunity({
      provider: "firecrawl",
      url,
      title,
      excerpt,
      retrievedAt,
      classification,
      ...(requestedScope ? { discoveryScope: requestedScope } : {}),
      extraEvidence,
    }),
  };
}

function mapFirecrawlResults(params: {
  rows: readonly unknown[];
  activePlan: DiscoveryPlan;
  requestedScope?: WebSearchScope;
  retrievedAt: string;
  key: string;
  limit: number;
  page: ProviderSearchResult;
}): void {
  for (const raw of params.rows) {
    const mapped = mapSingleFirecrawlRow(
      raw,
      params.activePlan,
      params.requestedScope,
      params.retrievedAt,
    );
    if ("invalid" in mapped) {
      fail(params.page, "firecrawl", "invalid-response");
      continue;
    }
    if ("skip" in mapped) continue;
    if (
      appendSafeOpportunity(
        params.page,
        "firecrawl",
        mapped.job,
        params.key,
        params.limit,
      )
    ) {
      break;
    }
  }
}

async function runFirecrawlSearch(params: {
  cfg: ParsedFirecrawlConfig;
  combinedPlan: DiscoveryPlan;
  perScopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>;
  query: SearchQuery;
  ctx: ProviderContext;
  deps: ProviderRuntimeDependencies;
}): Promise<ProviderSearchResult> {
  const { cfg, ctx, deps } = params;
  const page = newPage();
  if (ctx.cursor !== null) return fail(page, "firecrawl", "invalid-request");
  const key = await prepareKeyedSearch(
    "firecrawl",
    ["FIRECRAWL_API_KEY"],
    ctx,
    deps,
    page,
  );
  if (!key) return page;

  const { requestedScope, activePlan } = resolveActiveDiscoveryPlan(
    cfg.scopeStrategy,
    ctx.unit?.group,
    params.combinedPlan,
    params.perScopePlans,
  );
  const body = buildFirecrawlBody(
    cfg,
    params.query.text,
    activePlan,
    ctx.limit,
  );
  const payload = await requestJson({
    provider: "firecrawl",
    url: "https://api.firecrawl.dev/v2/search",
    init: {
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
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success || !parsed.data.success) {
    return fail(page, "firecrawl", "invalid-response");
  }
  mapFirecrawlResults({
    rows: parsed.data.data?.web ?? [],
    activePlan,
    requestedScope,
    retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
    key,
    limit: ctx.limit,
    page,
  });
  return page;
}

export function createFirecrawlProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = firecrawlConfigSchema.safeParse(config);
  if (!parsedConfig.success) {
    throw new TypeError("Invalid Firecrawl configuration");
  }
  const cfg = parsedConfig.data;
  const { combinedPlan, perScopePlans } = initScopePlans(cfg);

  return {
    id: "firecrawl",
    capabilities: structuredClone(firecrawlCapabilities),
    planExecution: ({ queries, maxUnits }) =>
      planWebDiscoveryExecution({
        strategy: cfg.scopeStrategy,
        combinedPlan,
        scopePlans: perScopePlans,
        queries,
        maxUnits,
        formatEffectiveQuery: (q, p) => buildFirecrawlQuery(q, p, 500),
      }),
    searchPage: (query, ctx) =>
      runFirecrawlSearch({
        cfg,
        combinedPlan,
        perScopePlans,
        query,
        ctx,
        deps,
      }),
  };
}
