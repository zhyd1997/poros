import type {
  ProviderCapabilities,
  ProviderContext,
  ProviderSearchResult,
  SearchProvider,
  SearchQuery,
} from "@workspace/core";
import { runContents, enrichmentSchema, acceptsUrl } from "./exa-contents.js";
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

const resultSchema = z.object({
  title: z.string().nullish(),
  url: z.string(),
  publishedDate: z.string().nullish(),
  highlights: z.array(z.string()).nullish(),
  text: z.string().nullish(),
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

function mapSingleExaRow(
  raw: unknown,
  activePlan: DiscoveryPlan,
  requestedScope: WebSearchScope | undefined,
  retrievedAt: string,
):
  | { invalid: true }
  | { skip: true }
  | { job: ReturnType<typeof buildWebOpportunity> } {
  const item = resultSchema.safeParse(raw);
  if (!item.success) return { invalid: true };
  const {
    url: rawUrl,
    title: rawTitle,
    highlights,
    text,
    publishedDate,
  } = item.data;
  const url = publicUrl(rawUrl);
  if (!url || !isUrlAllowedByPlan(url, activePlan)) return { skip: true };
  const title = cleanText(rawTitle ?? "");
  if (!title) return { invalid: true };
  const excerpt = cleanText(
    highlights?.length ? highlights.join(" ") : (text ?? ""),
  );
  const classification = classifyCandidate({ url, title, text: excerpt });
  if (!candidateMatchesPlan(classification, activePlan)) return { skip: true };
  const extraEvidence: EvidenceItem[] =
    publishedDate && cleanText(publishedDate)
      ? [
          {
            field: "indexed_at",
            excerpt: cleanText(publishedDate),
            status: "unknown",
          },
        ]
      : [];
  return {
    job: buildWebOpportunity({
      provider: "exa",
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

function mapExaResults(params: {
  results: readonly unknown[];
  activePlan: DiscoveryPlan;
  requestedScope?: WebSearchScope;
  retrievedAt: string;
  key: string;
  limit: number;
  page: ProviderSearchResult;
}): void {
  for (const raw of params.results) {
    const mapped = mapSingleExaRow(
      raw,
      params.activePlan,
      params.requestedScope,
      params.retrievedAt,
    );
    if ("invalid" in mapped) {
      fail(params.page, "exa", "invalid-response");
      continue;
    }
    if ("skip" in mapped) continue;
    if (
      appendSafeOpportunity(
        params.page,
        "exa",
        mapped.job,
        params.key,
        params.limit,
      )
    ) {
      break;
    }
  }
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
        ? runContents(ctx, deps, combinedPlan, cfg.enrichment)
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
