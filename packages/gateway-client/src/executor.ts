import {
  createExecutorBackedProvider,
  type ProviderCapabilities,
  type ProviderExecutionPlan,
  type ProviderExecutionResult,
  type ProviderExecutor,
  type ProviderPlanningContext,
  type ProviderSearchResult,
  type QueryExpander,
  type SearchProvider,
} from "@workspace/core";
import {
  GATEWAY_LIMITS,
  mapGatewayErrorToSearchError,
} from "@workspace/gateway-contracts";
import { GatewayClient, GatewayClientError } from "./client.js";

function emptyUsage(requests = 0, retries = 0) {
  return {
    requests,
    retries,
    modelInvocations: 0,
    inputTokens: null,
    outputTokens: null,
    reportedCost: null,
    estimatedCost: null,
  };
}

const FALLBACK_UPSTREAM_DISPATCHED_CODES = new Set([
  "PROVIDER_AUTH_FAILED",
  "PROVIDER_TIMEOUT",
  "UPSTREAM_RATE_LIMITED",
  "UPSTREAM_CREDIT_EXHAUSTED",
  "UPSTREAM_INVALID_RESPONSE",
  "UPSTREAM_UNAVAILABLE",
  "UPSTREAM_INVALID_REQUEST",
  "UPSTREAM_FAILURE",
]);

function usageFromGatewayError(error: GatewayClientError) {
  if (error.usage) {
    const retries = error.usage.retries ?? 0;
    if (!error.usage.upstreamDispatched) {
      return emptyUsage(0, retries);
    }
    if (error.usage.requests !== undefined) {
      return emptyUsage(error.usage.requests, retries);
    }
    // Conservative accounting when upstream dispatch occurred but exact count is uncertain.
    return emptyUsage(1, retries);
  }
  return emptyUsage(FALLBACK_UPSTREAM_DISPATCHED_CODES.has(error.code) ? 1 : 0);
}

/**
 * Create a `ProviderExecutor` that executes provider search operations against
 * a trusted Poros Gateway without requiring upstream provider API keys locally.
 */
export function createGatewayProviderExecutor(
  client: GatewayClient,
): ProviderExecutor {
  return {
    async execute(request, context): Promise<ProviderExecutionResult> {
      const start = performance.now();
      const boundedLimit = Math.min(
        Math.max(1, request.input.limit),
        GATEWAY_LIMITS.maxPageSize,
      );
      const boundedTimeoutMs =
        context.timeoutMs !== undefined
          ? Math.max(
              100,
              Math.min(
                Math.floor(context.timeoutMs),
                GATEWAY_LIMITS.maxProviderTimeoutMs,
              ),
            )
          : undefined;
      try {
        const response = await client.executeSearch(
          request.provider,
          {
            operation: "search",
            input: {
              query: request.input.query,
              cursor: request.input.cursor,
              limit: boundedLimit,
              ...(boundedTimeoutMs !== undefined
                ? { timeoutMs: boundedTimeoutMs }
                : {}),
              ...(request.input.unit !== undefined
                ? {
                    unit: {
                      id: request.input.unit.id,
                      ...(request.input.unit.group !== undefined
                        ? { group: request.input.unit.group }
                        : {}),
                    },
                  }
                : {}),
              ...(request.input.options !== undefined
                ? { options: request.input.options }
                : {}),
            },
          },
          context.signal,
          boundedTimeoutMs !== undefined
            ? { timeoutMs: boundedTimeoutMs }
            : undefined,
        );

        const data: ProviderSearchResult = {
          opportunities: response.data.opportunities,
          nextCursor: response.data.nextCursor,
          errors: response.data.errors,
          usage: response.data.usage,
        };

        return {
          provider: response.provider,
          operation: "search",
          data,
          metadata: {
            requestId: response.requestId,
            durationMs: response.metadata.durationMs,
            quotaUnits: response.metadata.quotaUnits,
          },
        };
      } catch (error) {
        if (context.signal.aborted) {
          throw error;
        }
        if (error instanceof GatewayClientError) {
          const detail = error.toDetail();
          const mapped = mapGatewayErrorToSearchError(request.provider, {
            ...detail,
            ...(detail.scope === undefined &&
            request.input.unit?.group !== undefined
              ? { scope: request.input.unit.group }
              : {}),
          });
          return {
            provider: request.provider,
            operation: "search",
            data: {
              opportunities: [],
              nextCursor: null,
              errors: [mapped],
              usage: usageFromGatewayError(error),
            },
            metadata: {
              ...(error.requestId !== undefined
                ? { requestId: error.requestId }
                : {}),
              durationMs: Math.max(0, Math.round(performance.now() - start)),
            },
          };
        }
        return {
          provider: request.provider,
          operation: "search",
          data: {
            opportunities: [],
            nextCursor: null,
            errors: [
              {
                provider: request.provider,
                ...(request.input.unit?.group !== undefined
                  ? { scope: request.input.unit.group }
                  : {}),
                code: "unavailable",
                message: "Provider unavailable",
                retryable: true,
              },
            ],
            usage: emptyUsage(0),
          },
          metadata: {
            durationMs: Math.max(0, Math.round(performance.now() - start)),
          },
        };
      }
    },
  };
}

export interface GatewaySearchProviderConfig {
  id: string;
  capabilities: ProviderCapabilities;
  options?: Record<string, unknown>;
  planExecution?: (context: ProviderPlanningContext) => ProviderExecutionPlan;
  client: GatewayClient;
}

/**
 * Create a `SearchProvider` backed by the trusted Gateway. Plugs directly into
 * `ProviderRegistry` and `SearchEngine` while preserving execution planning,
 * pagination, error handling, and partial-failure semantics.
 */
export function createGatewaySearchProvider(
  config: GatewaySearchProviderConfig,
): SearchProvider {
  const executor = createGatewayProviderExecutor(config.client);
  return createExecutorBackedProvider(
    {
      id: config.id,
      capabilities: config.capabilities,
      ...(config.options !== undefined ? { options: config.options } : {}),
      ...(config.planExecution ? { planExecution: config.planExecution } : {}),
    },
    executor,
  );
}

/**
 * Create a `QueryExpander` that executes bounded query expansion through the
 * trusted Gateway (never exposing upstream LLM API keys to the client).
 */
export function createGatewayQueryExpander(
  client: GatewayClient,
  providerId = "openai-compatible",
): QueryExpander {
  return {
    id: providerId,
    async expand(query, { model, signal }) {
      const response = await client.executeExpand(
        providerId,
        {
          operation: "expand",
          input: { query, model },
        },
        signal,
      );
      return {
        queries: response.data.queries,
        ...(response.data.usage !== undefined
          ? { usage: response.data.usage }
          : {}),
      };
    },
  };
}
