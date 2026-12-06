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
  buildWebOpportunity,
  candidateMatchesPlan,
  classifyCandidate,
  domainPatternSchema,
  isUrlAllowedByPlan,
  planWebDiscoveryExecution,
  resolveDiscoveryPlan,
  resolvePerScopeDiscoveryPlans,
  shapeScopedQuery,
  webSearchScopeSchema,
  webSearchScopeStrategySchema,
  type WebSearchScope,
} from "./web-discovery.js";

export {
  environmentCredentialResolver,
  type CredentialResolver,
} from "./http.js";

const isoTimestamp = z.iso.datetime({ offset: true });

const exaConfigSchema = z
  .strictObject({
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

export type ExaProviderConfig = z.input<typeof exaConfigSchema>;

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

function buildContentsParam(config: z.infer<typeof exaConfigSchema>) {
  if (config.contentMode === "none") return undefined;
  const contents: Record<string, unknown> = {};
  if (config.contentMode === "highlights") {
    contents.highlights =
      config.maxContentCharacters !== undefined
        ? { maxCharacters: config.maxContentCharacters }
        : true;
  } else {
    contents.text =
      config.maxContentCharacters !== undefined
        ? { maxCharacters: config.maxContentCharacters }
        : true;
  }
  if (config.maxAgeHours !== undefined) {
    contents.maxAgeHours = config.maxAgeHours;
  }
  return contents;
}

export function createExaProvider(
  config: unknown = {},
  deps: ProviderRuntimeDependencies = {},
): SearchProvider {
  const parsedConfig = exaConfigSchema.safeParse(config);
  if (!parsedConfig.success) throw new TypeError("Invalid Exa configuration");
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
  const contentsParam = buildContentsParam(cfg);

  return {
    id: "exa",
    capabilities: structuredClone(exaCapabilities),
    planExecution({ queries, maxUnits }) {
      return planWebDiscoveryExecution({
        strategy: cfg.scopeStrategy,
        combinedPlan,
        scopePlans: perScopePlans,
        queries,
        maxUnits,
      });
    },
    async searchPage(query, ctx) {
      const page = newPage();
      if (
        ctx.cursor !== null ||
        !Number.isSafeInteger(ctx.limit) ||
        ctx.limit < 1
      )
        return fail(page, "exa", "invalid-request");
      if (ctx.signal.aborted) return fail(page, "exa", "cancelled");
      const key = await resolveApiKey(deps, ["EXA_API_KEY"]);
      if (!key) return fail(page, "exa", "unauthorized");

      const requestedScope =
        cfg.scopeStrategy === "per-scope" &&
        ctx.unit?.group &&
        perScopePlans.has(ctx.unit.group as WebSearchScope)
          ? (ctx.unit.group as WebSearchScope)
          : undefined;
      const activePlan = requestedScope
        ? perScopePlans.get(requestedScope)!
        : combinedPlan;

      // 1. Discovery request (strictly one bounded upstream request per searchPage).
      const numResults = Math.min(
        ctx.limit,
        cfg.maxResultsPerQuery ?? 100,
        100,
      );
      const body: Record<string, unknown> = {
        query: shapeScopedQuery(query.text, activePlan),
        type: cfg.searchType,
        numResults,
      };
      if (activePlan.includeDomains && activePlan.includeDomains.length > 0) {
        body.includeDomains = activePlan.includeDomains;
      }
      if (activePlan.excludeDomains.length > 0) {
        body.excludeDomains = activePlan.excludeDomains;
      }
      if (cfg.startPublishedDate) {
        body.startPublishedDate = cfg.startPublishedDate;
      }
      if (cfg.endPublishedDate) {
        body.endPublishedDate = cfg.endPublishedDate;
      }
      if (cfg.userLocation) {
        body.userLocation = cfg.userLocation;
      }
      if (contentsParam) {
        body.contents = contentsParam;
      }

      const payload = await requestJson(
        "exa",
        "https://api.exa.ai/search",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": key },
          body: JSON.stringify(body),
        },
        ctx,
        deps,
        page,
      );
      if (page.errors.length) return page;
      const parsed = envelopeSchema.safeParse(payload);
      if (!parsed.success) return fail(page, "exa", "invalid-response");
      if (parsed.data.costDollars?.total !== undefined)
        page.usage.estimatedCost = {
          basis: "Exa costDollars.total",
          amount: parsed.data.costDollars.total,
          currency: "USD",
        };

      const retrievedAt = (deps.now?.() ?? new Date()).toISOString();
      for (const raw of parsed.data.results) {
        const item = resultSchema.safeParse(raw);
        if (!item.success) {
          fail(page, "exa", "invalid-response");
          continue;
        }
        const {
          url: rawUrl,
          title: rawTitle,
          highlights,
          text,
          publishedDate,
        } = item.data;
        const url = publicUrl(rawUrl);
        if (!url || !isUrlAllowedByPlan(url, activePlan)) continue;

        const title = cleanText(rawTitle ?? "");
        const excerpt = cleanText(
          highlights?.length ? highlights.join(" ") : (text ?? ""),
        );
        if (!title) {
          fail(page, "exa", "invalid-response");
          continue;
        }

        // 2. Deterministic candidate classification (no LLM required).
        const classification = classifyCandidate({ url, title, text: excerpt });
        if (!candidateMatchesPlan(classification, activePlan)) continue;

        // 3 & 4. Content normalization and conservative opportunity extraction.
        // Preserve page published/indexed date only as source evidence, never as confirmed job publishedAt.
        const extraEvidence =
          publishedDate && cleanText(publishedDate)
            ? [
                {
                  field: "indexed_at",
                  excerpt: cleanText(publishedDate),
                  status: "unknown" as const,
                },
              ]
            : [];
        const job = buildWebOpportunity({
          provider: "exa",
          url,
          title,
          excerpt,
          retrievedAt,
          classification,
          ...(requestedScope ? { discoveryScope: requestedScope } : {}),
          extraEvidence,
        });
        if (containsSecret(job, key)) {
          fail(page, "exa", "invalid-response");
          continue;
        }
        page.opportunities.push(job);
        if (page.opportunities.length >= ctx.limit) break;
      }
      return page;
    },
  };
}
