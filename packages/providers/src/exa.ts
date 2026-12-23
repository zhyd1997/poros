import { mapExaResults, acceptsUrl } from "./exa-rows.js";
import type {
  ProviderCapabilities,
  ProviderContext,
  ProviderSearchResult,
  SearchProvider,
  SearchQuery,
} from "@workspace/core";
import {
  runContents,
  enrichmentSchema,
  discoverySchema,
} from "./exa-contents.js";
import { z } from "zod";
import {
  fail,
  newPage,
  requestJson,
  type ProviderRuntimeDependencies,
} from "./http.js";
import { prepareKeyedSearch } from "./http/mapping.js";
import {
  domainPatternSchema,
  planWebDiscoveryExecution,
  webSearchScopeSchema,
  webSearchScopeStrategySchema,
  type DiscoveryPlan,
  type WebSearchScope,
} from "./web-discovery.js";
import {
  initScopePlans,
  resolveActiveDiscoveryPlan,
  shapeScopedQuery,
} from "./web-discovery/plans.js";

export {
  environmentCredentialResolver,
  type CredentialResolver,
} from "./http.js";

const isoTimestamp = z.iso.datetime({ offset: true });

const exaConfigSchema = z
  .strictObject({
    enrichment: enrichmentSchema.optional(),
    discovery: discoverySchema.optional(),
    scopeStrategy: webSearchScopeStrategySchema.default("combined"),
    scopes: z.array(webSearchScopeSchema).min(1).optional(),
    includeDomains: z.array(domainPatternSchema).min(1).max(100).optional(),
    excludeDomains: z.array(domainPatternSchema).min(1).max(100).optional(),
    searchType: z.enum(["auto", "lite", "deep-lite", "deep"]).default("auto"),
    maxResultsPerQuery: z.int().min(1).max(100).optional(),
    contentMode: z.enum(["highlights", "text", "none"]).default("highlights"),
    maxContentCharacters: z.int().min(400).max(20_000).optional(),
    maxAgeHours: z.int().min(-1).max(8760).optional(),
    startPublishedDate: isoTimestamp.optional(),
    endPublishedDate: isoTimestamp.optional(),
    userLocation: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .optional(),
    includeUncertainCandidates: z.boolean().default(false),
  })
  .refine(
    ({ startPublishedDate, endPublishedDate }) =>
      !startPublishedDate ||
      !endPublishedDate ||
      Date.parse(startPublishedDate) <= Date.parse(endPublishedDate),
    "Invalid Exa date range",
  )
  .refine(
    ({ searchType, maxAgeHours }) =>
      !(searchType === "lite" && maxAgeHours !== undefined),
    "Exa lite search does not support maxAgeHours",
  )
  .refine(
    ({ contentMode, maxContentCharacters, maxAgeHours }) =>
      !(
        contentMode === "none" &&
        (maxContentCharacters !== undefined || maxAgeHours !== undefined)
      ),
    "Exa content options require highlights or text contentMode",
  );

export const exaOptions = Object.keys(exaConfigSchema.shape);
export type ExaProviderConfig = z.input<typeof exaConfigSchema>;
type ParsedExaConfig = z.infer<typeof exaConfigSchema>;

const envelopeSchema = z.object({
  results: z.array(z.unknown()),
  costDollars: z
    .object({ total: z.number().nonnegative().optional() })
    .nullish(),
});

export const exaCapabilities: ProviderCapabilities = {
  pagination: false,
  filters: [],
};

function buildContentsParam(config: ParsedExaConfig) {
  if (config.contentMode === "none") return undefined;
  const maxOpts =
    config.maxContentCharacters !== undefined
      ? { maxCharacters: config.maxContentCharacters }
      : true;
  const contents: Record<string, unknown> =
    config.contentMode === "highlights"
      ? { highlights: maxOpts }
      : { text: maxOpts };
  if (config.maxAgeHours !== undefined) {
    contents.maxAgeHours = config.maxAgeHours;
  }
  return contents;
}

function buildExaBody(
  cfg: ParsedExaConfig,
  queryText: string,
  activePlan: DiscoveryPlan,
  limit: number,
  contentsParam: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    query: shapeScopedQuery(queryText, activePlan),
    type: cfg.searchType,
    numResults: Math.min(limit, cfg.maxResultsPerQuery ?? 100, 100),
  };
  if (activePlan.includeDomains?.length) {
    body.includeDomains = activePlan.includeDomains;
  }
  if (activePlan.excludeDomains.length) {
    body.excludeDomains = activePlan.excludeDomains;
  }
  if (cfg.startPublishedDate) body.startPublishedDate = cfg.startPublishedDate;
  if (cfg.endPublishedDate) body.endPublishedDate = cfg.endPublishedDate;
  if (cfg.userLocation) body.userLocation = cfg.userLocation;
  if (contentsParam) body.contents = contentsParam;
  return body;
}

async function runExaSearch(params: {
  cfg: ParsedExaConfig;
  combinedPlan: DiscoveryPlan;
  perScopePlans: ReadonlyMap<WebSearchScope, DiscoveryPlan>;
  contentsParam: Record<string, unknown> | undefined;
  query: SearchQuery;
  ctx: ProviderContext;
  deps: ProviderRuntimeDependencies;
}): Promise<ProviderSearchResult> {
  const { cfg, ctx, deps } = params;
  const page = newPage();
  if (ctx.cursor !== null) return fail(page, "exa", "invalid-request");
  const key = await prepareKeyedSearch("exa", ["EXA_API_KEY"], ctx, deps, page);
  if (!key) return page;

  const { requestedScope, activePlan } = resolveActiveDiscoveryPlan(
    cfg.scopeStrategy,
    ctx.unit?.group,
    params.combinedPlan,
    params.perScopePlans,
  );
  const body = buildExaBody(
    cfg,
    params.query.text,
    activePlan,
    ctx.limit,
    params.contentsParam,
  );
  const payload = await requestJson({
    provider: "exa",
    url: "https://api.exa.ai/search",
    init: {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": key },
      body: JSON.stringify(body),
    },
    ctx,
    deps,
    page,
  });
  if (page.errors.length) return page;
  const parsed = envelopeSchema.safeParse(payload);
  if (!parsed.success) return fail(page, "exa", "invalid-response");
  if (parsed.data.costDollars?.total !== undefined) {
    page.usage.estimatedCost = {
      basis: "Exa costDollars.total",
      amount: parsed.data.costDollars.total,
      currency: "USD",
    };
  }
  mapExaResults({
    seedLimit: cfg.discovery?.enabled ? cfg.discovery.maxSeeds : undefined,
    results: parsed.data.results,
    activePlan,
    requestedScope,
    retrievedAt: (deps.now?.() ?? new Date()).toISOString(),
    key,
    limit: ctx.limit,
    page,
  });
  return page;
}

export function createExaProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = exaConfigSchema.safeParse(config);
  if (!parsedConfig.success) throw new TypeError("Invalid Exa configuration");
  const cfg = parsedConfig.data;
  const { combinedPlan, perScopePlans } = initScopePlans(cfg);
  const contentsParam = buildContentsParam(cfg);

  return {
    id: "exa",
    capabilities: structuredClone(exaCapabilities),
    ...(cfg.discovery?.enabled
      ? {
          discovery: {
            ...cfg.discovery,
            maxCandidates: cfg.discovery.maxSeeds,
            accepts: (url: string) => acceptsUrl(url, combinedPlan),
          },
        }
      : {}),
    ...(cfg.enrichment?.enabled
      ? {
          enrichment: {
            ...cfg.enrichment,
            accepts: (url: string) => acceptsUrl(url, combinedPlan),
          },
        }
      : {}),
    planExecution: ({ queries, maxUnits }) =>
      planWebDiscoveryExecution({
        strategy: cfg.scopeStrategy,
        combinedPlan,
        scopePlans: perScopePlans,
        queries,
        maxUnits,
      }),
    searchPage: (query, ctx) =>
      ctx.followUp
        ? runContents(
            ctx,
            deps,
            resolveActiveDiscoveryPlan(
              cfg.scopeStrategy,
              ctx.unit?.group,
              combinedPlan,
              perScopePlans,
            ),
            cfg,
          )
        : runExaSearch({
            cfg,
            combinedPlan,
            perScopePlans,
            contentsParam,
            query,
            ctx,
            deps,
          }),
  };
}
