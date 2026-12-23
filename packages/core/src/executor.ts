import type {
  ProviderCapabilities,
  ProviderExecutionPlan,
  ProviderPlanningContext,
  ProviderRegistry,
  ProviderSearchResult,
  ProviderUnitContext,
  SearchProvider,
} from "./provider.js";
import type { SearchQuery } from "./request.js";

export type ProviderExecutionOperation = "search";

export interface ProviderSearchExecutionInput {
  query: SearchQuery;
  cursor: string | null;
  limit: number;
  followUp?: import("./follow-up.js").FollowUp;
  unit?: ProviderUnitContext;
  options?: Record<string, unknown>;
}

export interface ProviderExecutionRequest {
  provider: string;
  operation: ProviderExecutionOperation;
  input: ProviderSearchExecutionInput;
}

export interface ProviderExecutionContext {
  signal: AbortSignal;
  requestId?: string;
  timeoutMs?: number;
}

export interface ProviderExecutionMetadata {
  requestId?: string;
  durationMs: number;
  quotaUnits?: number;
}

export interface ProviderExecutionResult {
  provider: string;
  operation: ProviderExecutionOperation;
  data: ProviderSearchResult;
  metadata: ProviderExecutionMetadata;
}

export interface ProviderExecutor {
  execute(
    request: ProviderExecutionRequest,
    context: ProviderExecutionContext,
  ): Promise<ProviderExecutionResult>;
}

export interface DirectProviderExecutorOptions {
  now?: () => number;
}

/**
 * Execute provider operations directly against locally registered `SearchProvider`
 * adapters while preserving existing timeout, cancellation, usage, and error semantics.
 */
export function createDirectProviderExecutor(
  registry: ProviderRegistry,
  options: DirectProviderExecutorOptions = {},
): ProviderExecutor {
  const now = options.now ?? (() => performance.now());

  return {
    async execute(request, context): Promise<ProviderExecutionResult> {
      const start = now();
      const provider = registry.get(request.provider);
      const data = await provider.searchPage(request.input.query, {
        cursor: request.input.cursor,
        followUp: request.input.followUp,
        limit: request.input.limit,
        signal: context.signal,
        ...(context.timeoutMs !== undefined
          ? { timeoutMs: context.timeoutMs }
          : {}),
        ...(request.input.unit !== undefined
          ? { unit: request.input.unit }
          : {}),
      });
      return {
        provider: request.provider,
        operation: request.operation,
        data,
        metadata: {
          ...(context.requestId !== undefined
            ? { requestId: context.requestId }
            : {}),
          durationMs: Math.max(0, Math.round(now() - start)),
        },
      };
    },
  };
}

export interface ExecutorBackedProviderConfig {
  id: string;
  capabilities: ProviderCapabilities;
  options?: Record<string, unknown>;
  discovery?: SearchProvider["discovery"];
  enrichment?: SearchProvider["enrichment"];
  planExecution?: (context: ProviderPlanningContext) => ProviderExecutionPlan;
}

/**
 * Wrap any `ProviderExecutor` (Direct or Gateway) as a `SearchProvider` so
 * `SearchEngine` executes identically regardless of execution mode.
 */
export function createExecutorBackedProvider(
  config: ExecutorBackedProviderConfig,
  executor: ProviderExecutor,
): SearchProvider {
  const provider: SearchProvider = {
    id: config.id,
    discovery: config.discovery,
    enrichment: config.enrichment,
    capabilities: structuredClone(config.capabilities),
    ...(config.planExecution ? { planExecution: config.planExecution } : {}),
    async searchPage(query, context): Promise<ProviderSearchResult> {
      const result = await executor.execute(
        {
          provider: config.id,
          operation: "search",
          input: {
            query,
            cursor: context.cursor,
            ...(context.followUp ? { followUp: context.followUp } : {}),
            limit: context.limit,
            ...(context.unit !== undefined ? { unit: context.unit } : {}),
            ...(config.options !== undefined
              ? { options: config.options }
              : {}),
          },
        },
        {
          signal: context.signal,
          ...(context.timeoutMs !== undefined
            ? { timeoutMs: context.timeoutMs }
            : {}),
        },
      );
      return result.data;
    },
  };
  return provider;
}
