import { discoverJobs } from "../scheduler/follow-up.js";
import { enrichCandidates } from "../processing/enrichment.js";
import { z } from "zod";
import {
  ProviderRegistry,
  supportedFilters,
  validateProviderExecutionPlan,
  type ProviderExecutionPlan,
  type SearchProvider,
} from "../provider.js";
import {
  EXECUTION_LIMITS,
  executionPolicySchema,
  providerId,
  searchRequestSchema,
  type SearchPlan,
  type SearchQuery,
  type SearchRequest,
} from "../request.js";
import type {
  ProviderExecution,
  SearchError,
  SearchResult,
} from "../result.js";
import { totalUsage } from "../page.js";
import { deduplicateJobs, processJobs } from "../processing.js";
import { llmSelectionSchema, type QueryExpander } from "../expansion.js";
import { defaultClock, type SearchClock } from "./search-clock.js";
import { createSearchContext, type SearchOptions } from "./search-context.js";
import {
  collectProvider,
  type ProviderCollectionResult,
} from "../scheduler/provider-collector.js";
import {
  capTotalPlannedUnits,
  collectPlannedProvider,
} from "../scheduler/planned-collector.js";
import {
  expandQuery,
  type QueryExpansionOutcome,
} from "../expansion/query-expansion.js";
import { verifyUncertainCandidates } from "../verification/publication.js";

interface ExecutionEntry {
  id: string;
  provider: SearchProvider;
  queries: SearchQuery[];
  executionPlan?: ProviderExecutionPlan;
}

function overallExecutionStatus(
  providers: readonly ProviderExecution[],
): SearchResult["metadata"]["status"] {
  if (providers.every((p) => p.status === "complete")) return "complete";
  if (
    providers.some((p) => p.status === "complete" || p.status === "partial")
  ) {
    return "partial";
  }
  return "failed";
}

function buildResultLimit(
  totalMatched: number,
  returnedCount: number,
  maxResults: number,
) {
  if (totalMatched <= returnedCount) return undefined;
  return {
    limited: true as const,
    reason: "max-results" as const,
    maxResults,
    totalMatched,
    returnedCount,
    omittedCount: totalMatched - returnedCount,
  };
}

export class SearchEngine {
  private readonly expanders = new Map<string, QueryExpander>();

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly time: SearchClock = defaultClock,
    expanders: readonly QueryExpander[] = [],
  ) {
    for (const expander of expanders) {
      providerId.parse(expander.id);
      if (this.expanders.has(expander.id)) {
        throw new TypeError("Duplicate query expander");
      }
      this.expanders.set(expander.id, expander);
    }
  }

  plan(request: SearchRequest, options: SearchOptions): SearchPlan {
    const input = searchRequestSchema.parse(request);
    const policy = executionPolicySchema.parse(options.policy ?? {});
    const llm = llmSelectionSchema.optional().parse(options.llm);
    if (llm && !this.expanders.has(llm.provider)) {
      throw new TypeError("Unknown query expander");
    }
    const ids = z
      .array(providerId)
      .min(1)
      .max(EXECUTION_LIMITS.maxProviders)
      .parse(options.providers);

    let totalPlannedUnits = 0;
    const providers = [...new Set(ids)].sort().map((id) => {
      const provider = this.registry.get(id);
      const baseQuery: SearchQuery = {
        text: input.query,
        filters: supportedFilters(input.filters ?? {}, provider.capabilities),
      };
      if (!provider.planExecution) {
        totalPlannedUnits += 1;
        return { id, queries: [baseQuery] };
      }
      const executionPlan = validateProviderExecutionPlan(
        provider.planExecution({
          queries: [baseQuery],
          maxUnits: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
        }),
        EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
      );
      totalPlannedUnits += executionPlan.units.length;
      return {
        id,
        queries: [baseQuery],
        ...(executionPlan.strategy !== undefined
          ? { strategy: executionPlan.strategy }
          : {}),
        ...(executionPlan.groups !== undefined
          ? { configuredScopes: [...executionPlan.groups] }
          : {}),
        units: executionPlan.units,
      };
    });

    if (totalPlannedUnits > EXECUTION_LIMITS.maxTotalPlannedUnits) {
      throw new TypeError("Total planned execution units exceed limit");
    }

    return {
      ...(llm && { llm }),
      referenceTime: new Date(this.time.now()).toISOString(),
      providers,
      policy,
    };
  }

  private buildExecutionEntries(
    plan: SearchPlan,
    variants: readonly string[],
  ): ExecutionEntry[] {
    const entries: ExecutionEntry[] = plan.providers.map((providerPlan) => {
      const provider = this.registry.get(providerPlan.id);
      const original = providerPlan.queries[0]!;
      for (const text of variants) {
        providerPlan.queries.push({ ...original, text });
      }
      if (!provider.planExecution) {
        return { id: providerPlan.id, provider, queries: providerPlan.queries };
      }
      const executionPlan = validateProviderExecutionPlan(
        provider.planExecution({
          queries: providerPlan.queries,
          maxUnits: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
        }),
        EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
      );
      return {
        id: providerPlan.id,
        provider,
        queries: providerPlan.queries,
        executionPlan,
      };
    });
    capTotalPlannedUnits(entries, EXECUTION_LIMITS.maxTotalPlannedUnits);
    return entries;
  }

  private assembleResult(params: {
    runs: readonly ProviderCollectionResult[];
    expansion?: QueryExpansionOutcome;
    verification?: {
      metadata: NonNullable<SearchResult["metadata"]["verification"]>;
      errors: SearchError[];
    };
    processed: ReturnType<typeof processJobs>;
    validRowCount: number;
    maxResults: number;
  }): SearchResult {
    const {
      runs,
      expansion,
      verification,
      processed,
      validRowCount,
      maxResults,
    } = params;
    const providers = runs.map((run) => run.execution);
    const resultLimit = buildResultLimit(
      processed.totalMatched,
      processed.opportunities.length,
      maxResults,
    );

    return {
      schemaVersion: 1,
      opportunities: processed.opportunities,
      errors: [
        ...(expansion?.errors ?? []),
        ...runs.flatMap((run) => run.errors),
        ...(verification?.errors ?? []),
      ],
      metadata: {
        ...(expansion && { expansion: expansion.metadata }),
        ...(verification && { verification: verification.metadata }),
        executionId: crypto.randomUUID(),
        status: overallExecutionStatus(providers),
        providers,
        counts: {
          retrieved: providers.reduce((sum, p) => sum + p.retrieved, 0),
          valid: validRowCount,
          unique: processed.unique,
          filteredOut: processed.filteredOut,
          returned: processed.opportunities.length,
        },
        usage: totalUsage([
          ...providers.map((p) => p.usage),
          ...(expansion ? [expansion.metadata.usage] : []),
        ]),
        ...(resultLimit ? { resultLimit } : {}),
      },
    };
  }

  async search(
    request: SearchRequest,
    options: SearchOptions,
  ): Promise<SearchResult> {
    const input = searchRequestSchema.parse(request);
    const plan = this.plan(input, options);
    const { runtime, clearDeadline } = createSearchContext(
      plan,
      options,
      this.time,
    );

    try {
      const expansion = plan.llm
        ? await expandQuery(
            this.expanders.get(plan.llm.provider)!,
            plan.llm,
            input.query,
            runtime,
          )
        : undefined;
      const executionEntries = this.buildExecutionEntries(
        plan,
        expansion?.variants ?? [],
      );
      const runs = await Promise.all(
        executionEntries.map(({ provider, queries, executionPlan }) =>
          executionPlan
            ? collectPlannedProvider(provider, executionPlan, runtime)
            : collectProvider(provider, queries, runtime),
        ),
      );
      for (const run of runs) {
        const provider = this.registry.get(run.execution.provider);
        if (provider.discovery) await discoverJobs({ provider, runtime, run });
      }
      const rows = runs.flatMap((run) => run.rows);
      const referenceMs = Date.parse(plan.referenceTime);
      const uniqueJobs = deduplicateJobs(rows, referenceMs);
      for (const run of runs) {
        const provider = this.registry.get(run.execution.provider);
        if (provider.enrichment)
          await enrichCandidates(
            { provider, runtime, run },
            uniqueJobs,
            input,
            referenceMs,
          );
      }
      const verification =
        options.verification?.enabled === true && options.publicationVerifier
          ? await verifyUncertainCandidates({
              uniqueJobs,
              request: input,
              referenceTime: plan.referenceTime,
              verifier: options.publicationVerifier,
              policy: options.verification,
              runtime,
            })
          : undefined;
      const processed = processJobs(
        uniqueJobs,
        input,
        referenceMs,
        plan.policy.maxResults,
        { alreadyDeduplicated: true },
      );

      return this.assembleResult({
        runs,
        expansion,
        verification,
        processed,
        validRowCount: rows.length,
        maxResults: plan.policy.maxResults,
      });
    } finally {
      clearDeadline();
    }
  }
}
