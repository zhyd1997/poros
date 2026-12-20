import type {
  ExecutionPolicy,
  SearchClock,
  SearchResult,
} from "@workspace/core";
import {
  GatewayClientError,
  type GatewayClient,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import {
  createPublicPagePublicationVerifier,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import type { PublicationVerifier } from "@workspace/core";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import { executeAssembledSearch } from "./execution.js";
import { mapGatewayClientError } from "./gateway-errors.js";
import {
  createRequestLifecycle,
  isAbortError,
  isTimeoutError,
} from "./lifecycle.js";
import type { AgentHostBounds } from "./limits.js";
import {
  projectSearchResult,
  type ProjectedSearchResult,
} from "./projection.js";
import { fitSearchResultToByteLimit } from "./response-budget.js";
import type { SearchPlan } from "./search-plan.js";
import { projectedSearchResultSchema, searchResultSchema } from "./schemas.js";

export async function executeSearchPlan(params: {
  readonly plan: SearchPlan;
  readonly context?: {
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
    readonly measureResponseBytes?: (
      candidate: ProjectedSearchResult,
    ) => number;
  };
  readonly secrets: readonly string[];
  readonly hostBounds: AgentHostBounds;
  readonly executionMode: "direct" | "gateway" | "fixture";
  readonly executionConfig: ResolvedExecutionConfig;
  readonly nowMs: () => number;
  readonly clock?: SearchClock;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly gatewayDeps?: GatewayClientDependencies;
  readonly providerDeps?: Partial<ProviderRuntimeDependencies>;
  readonly publicationVerifier?: PublicationVerifier;
  readonly llmFetch?: typeof fetch;
  readonly resolveGatewayClient: (
    remainingMs: number | undefined,
    minProviderTimeoutMs: number,
  ) => GatewayClient | undefined;
}): Promise<ProjectedSearchResult> {
  const { plan, context, secrets, hostBounds } = params;
  const input = plan.input;
  const uniqueProviders = plan.selectedProviders;
  const policyWithProviderTimeouts = plan.boundedPolicy;

  const lifecycle = createRequestLifecycle({
    signal: context?.signal,
    deadlineAtMs: context?.deadlineAtMs,
    deadlineMs: policyWithProviderTimeouts.deadlineMs,
    now: params.nowMs,
  });

  try {
    if (lifecycle.isTimedOut()) {
      throw new AgentRuntimeError({
        code: "REQUEST_TIMEOUT",
        message: "Search exceeded configured lifecycle deadline.",
        status: 504,
      });
    }

    const remainingMs = lifecycle.remainingMs();
    const coreBudgetMs =
      remainingMs !== undefined
        ? context?.deadlineAtMs !== undefined && remainingMs > 25
          ? Math.floor(remainingMs - 15)
          : Math.max(1, Math.floor(remainingMs))
        : undefined;
    const clampedProviderTimeouts =
      policyWithProviderTimeouts.providerTimeouts && coreBudgetMs !== undefined
        ? Object.fromEntries(
            Object.entries(policyWithProviderTimeouts.providerTimeouts).map(
              ([id, ms]) => [id, Math.max(1, Math.min(ms, coreBudgetMs))],
            ),
          )
        : policyWithProviderTimeouts.providerTimeouts;
    const effectivePolicy: ExecutionPolicy =
      coreBudgetMs !== undefined
        ? {
            ...policyWithProviderTimeouts,
            deadlineMs: Math.max(
              1,
              Math.min(policyWithProviderTimeouts.deadlineMs, coreBudgetMs),
            ),
            timeoutMs: Math.max(
              1,
              Math.min(policyWithProviderTimeouts.timeoutMs, coreBudgetMs),
            ),
            ...(clampedProviderTimeouts
              ? { providerTimeouts: clampedProviderTimeouts }
              : {}),
          }
        : policyWithProviderTimeouts;

    const maxSelectedProviderTimeoutMs = Math.max(
      effectivePolicy.timeoutMs,
      ...uniqueProviders.map(
        (id) =>
          effectivePolicy.providerTimeouts?.[id] ?? effectivePolicy.timeoutMs,
      ),
    );
    const gatewayClient =
      params.executionMode === "gateway"
        ? params.resolveGatewayClient(remainingMs, maxSelectedProviderTimeoutMs)
        : undefined;

    const verificationPolicy = input.verification?.enabled
      ? {
          enabled: true,
          maxRequests: Math.min(
            input.verification.maxRequests ??
              hostBounds.maxVerificationRequests,
            hostBounds.maxVerificationRequests,
          ),
          ...(input.verification.timeoutMs !== undefined
            ? { timeoutMs: input.verification.timeoutMs }
            : {}),
        }
      : undefined;
    const publicationVerifier = verificationPolicy
      ? (params.publicationVerifier ??
        createPublicPagePublicationVerifier({
          ...(params.providerDeps?.fetch
            ? { fetch: params.providerDeps.fetch }
            : {}),
          now: () => new Date(params.nowMs()),
        }))
      : undefined;

    let result: SearchResult;
    try {
      result = await executeAssembledSearch({
        request: {
          query: input.query,
          ...(input.filters !== undefined ? { filters: input.filters } : {}),
          ...(input.preferences !== undefined
            ? { preferences: input.preferences }
            : {}),
        },
        providers: uniqueProviders,
        policy: effectivePolicy,
        ...(input.llm ? { llm: input.llm } : {}),
        ...(verificationPolicy
          ? { verification: verificationPolicy, publicationVerifier }
          : {}),
        ...(context?.signal ? { signal: context.signal } : {}),
        clock: params.clock,
        assembly: {
          executionConfig: params.executionConfig,
          providers: plan.mergedOptions,
          llm: plan.llmConfig,
          env: params.directEnv,
          gatewayClient,
          gatewayDeps: params.gatewayDeps,
          providerDeps: params.providerDeps,
          llmFetch: params.llmFetch,
          selectedProviderIds: uniqueProviders,
        },
        guardSecrets: secrets,
      });
    } catch (error) {
      if (lifecycle.isCallerCancelled()) {
        throw new AgentRuntimeError({
          code: "REQUEST_CANCELLED",
          message: "Search was cancelled.",
          status: 408,
        });
      }
      if (lifecycle.isTimedOut() || isTimeoutError(error, lifecycle)) {
        throw new AgentRuntimeError({
          code: "REQUEST_TIMEOUT",
          message: "Search exceeded configured lifecycle deadline.",
          status: 504,
        });
      }
      if (isAbortError(error, context?.signal)) {
        throw new AgentRuntimeError({
          code: "REQUEST_CANCELLED",
          message: "Search was cancelled.",
          status: 408,
        });
      }
      if (error instanceof GatewayClientError) {
        throw mapGatewayClientError(error, secrets);
      }
      if (error instanceof AgentRuntimeError) {
        throw error;
      }
      throw new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: redactSecretText(
          error instanceof Error ? error.message : "Search execution failed.",
          secrets,
        ),
      });
    }

    const projection = plan.projection ?? input.response?.projection;
    const projected = projectSearchResult(result, projection);
    const effectiveMaxResponseBytes =
      input.response?.maxResponseBytes !== undefined
        ? Math.min(input.response.maxResponseBytes, hostBounds.maxResponseBytes)
        : hostBounds.maxResponseBytes;

    const fitted = fitSearchResultToByteLimit(projected, {
      maxResponseBytes: effectiveMaxResponseBytes,
      ...(input.response?.maxResponseBytes !== undefined
        ? { requestedMaxResponseBytes: input.response.maxResponseBytes }
        : {}),
      ...(projection !== undefined ? { projection } : {}),
      measureBytes: context?.measureResponseBytes,
      secrets,
    });

    const validatedResult =
      projection === "compact"
        ? projectedSearchResultSchema.safeParse(fitted)
        : searchResultSchema.safeParse(fitted);
    if (!validatedResult.success) {
      throw new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: "Search result failed output schema verification.",
      });
    }

    return fitted;
  } finally {
    lifecycle.dispose();
  }
}
