import type {
  ExecutionPolicy,
  PublicationVerifier,
  SearchClock,
  SearchResult,
} from "@workspace/core";
import {
  GatewayClientError,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import {
  createPublicPagePublicationVerifier,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import {
  mapGatewayClientError,
  mapLifecycleInterruption,
} from "./error-mapping.js";
import { executeAssembledSearch } from "./execution.js";
import type { AgentHostBounds } from "./limits.js";
import type { OperationContext } from "./operation-context.js";
import {
  projectSearchResult,
  type ProjectedSearchResult,
} from "./projection.js";
import { fitSearchResultToByteLimit } from "./response-budget.js";
import { projectedSearchResultSchema, searchResultSchema } from "./schemas.js";
import type { InternalSearchPlan } from "./search-plan.js";

function clampPolicyToRemainingBudget(
  policy: ExecutionPolicy,
  remainingMs: number | undefined,
  hostDeadlineAtMs: number | undefined,
  nowMs: () => number,
  isCallerCancelled: boolean,
): ExecutionPolicy {
  if (remainingMs === undefined) return policy;
  const floored = Math.floor(remainingMs);
  if (floored <= 0) {
    if (isCallerCancelled) {
      return {
        ...policy,
        deadlineMs: 1,
        timeoutMs: 1,
      };
    }
    throw new AgentRuntimeError({
      code: "REQUEST_TIMEOUT",
      message: "Search exceeded configured lifecycle deadline.",
      status: 504,
    });
  }
  const hostRem =
    hostDeadlineAtMs !== undefined
      ? Math.floor(hostDeadlineAtMs - nowMs())
      : undefined;
  const coreBudgetMs =
    hostRem !== undefined && hostRem > 25
      ? Math.min(floored, hostRem - 15)
      : floored;
  const providerTimeouts = policy.providerTimeouts
    ? Object.fromEntries(
        Object.entries(policy.providerTimeouts).map(([id, ms]) => [
          id,
          Math.max(1, Math.min(ms, coreBudgetMs)),
        ]),
      )
    : undefined;
  return {
    ...policy,
    deadlineMs: Math.max(1, Math.min(policy.deadlineMs, coreBudgetMs)),
    timeoutMs: Math.max(1, Math.min(policy.timeoutMs, coreBudgetMs)),
    ...(providerTimeouts ? { providerTimeouts } : {}),
  };
}

function resolveVerificationSetup(params: ExecutePlanParams) {
  const input = params.plan.normalizedInput;
  if (!input.verification?.enabled) {
    return { verificationPolicy: undefined, publicationVerifier: undefined };
  }
  const verificationPolicy = {
    enabled: true as const,
    maxRequests: Math.min(
      input.verification.maxRequests ??
        params.hostBounds.maxVerificationRequests,
      params.hostBounds.maxVerificationRequests,
    ),
    ...(input.verification.timeoutMs !== undefined
      ? { timeoutMs: input.verification.timeoutMs }
      : {}),
  };
  const publicationVerifier =
    params.publicationVerifier ??
    createPublicPagePublicationVerifier({
      ...(params.providerDeps?.fetch
        ? { fetch: params.providerDeps.fetch }
        : {}),
      now: () => new Date(params.nowMs()),
    });
  return { verificationPolicy, publicationVerifier };
}

export interface ExecutePlanParams {
  readonly plan: InternalSearchPlan;
  readonly op: OperationContext;
  readonly hostBounds: AgentHostBounds;
  readonly executionConfig: ResolvedExecutionConfig;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly gatewayDeps?: GatewayClientDependencies;
  readonly providerDeps?: Partial<ProviderRuntimeDependencies>;
  readonly publicationVerifier?: PublicationVerifier;
  readonly llmFetch?: typeof fetch;
  readonly clock?: SearchClock;
  readonly nowMs: () => number;
  readonly measureResponseBytes?: (candidate: ProjectedSearchResult) => number;
}

export async function executeSearchPlan(
  params: ExecutePlanParams,
): Promise<ProjectedSearchResult> {
  const { plan, op, hostBounds } = params;
  if (op.lifecycle.isTimedOut()) {
    throw new AgentRuntimeError({
      code: "REQUEST_TIMEOUT",
      message: "Search exceeded configured lifecycle deadline.",
      status: 504,
    });
  }
  const effectivePolicy = clampPolicyToRemainingBudget(
    plan.policy,
    op.lifecycle.remainingMs(),
    op.callContext?.deadlineAtMs,
    params.nowMs,
    op.lifecycle.isCallerCancelled(),
  );
  const maxSelectedProviderTimeoutMs = Math.max(
    effectivePolicy.timeoutMs,
    ...plan.selectedProviders.map(
      (id) =>
        effectivePolicy.providerTimeouts?.[id] ?? effectivePolicy.timeoutMs,
    ),
  );
  const gatewayClient =
    params.executionConfig.mode === "gateway"
      ? op.createGatewayClient(maxSelectedProviderTimeoutMs)
      : undefined;
  const input = plan.normalizedInput;
  const { verificationPolicy, publicationVerifier } =
    resolveVerificationSetup(params);

  const result = await runAssembledSearch(params, {
    effectivePolicy,
    gatewayClient,
    verificationPolicy,
    publicationVerifier,
  });
  const projection = input.response?.projection;
  const fitted = fitSearchResultToByteLimit(
    projectSearchResult(result, projection),
    {
      maxResponseBytes:
        plan.effectiveMaxResponseBytes ?? hostBounds.maxResponseBytes,
      ...(input.response?.maxResponseBytes !== undefined
        ? { requestedMaxResponseBytes: input.response.maxResponseBytes }
        : {}),
      ...(projection !== undefined ? { projection } : {}),
      measureBytes: params.measureResponseBytes,
      secrets: op.secrets,
    },
  );
  const schema =
    projection === "compact" ? projectedSearchResultSchema : searchResultSchema;
  if (!schema.safeParse(fitted).success) {
    throw new AgentRuntimeError({
      code: "EXECUTION_FAILED",
      message: "Search result failed output schema verification.",
    });
  }
  return fitted;
}

async function runAssembledSearch(
  params: ExecutePlanParams,
  exec: {
    readonly effectivePolicy: ExecutionPolicy;
    readonly gatewayClient:
      | ReturnType<OperationContext["createGatewayClient"]>
      | undefined;
    readonly verificationPolicy:
      | {
          readonly enabled: true;
          readonly maxRequests: number;
          readonly timeoutMs?: number;
        }
      | undefined;
    readonly publicationVerifier: PublicationVerifier | undefined;
  },
): Promise<SearchResult> {
  const { plan, op } = params;
  const input = plan.normalizedInput;
  try {
    return await executeAssembledSearch({
      request: {
        query: input.query,
        ...(input.filters !== undefined ? { filters: input.filters } : {}),
        ...(input.preferences !== undefined
          ? { preferences: input.preferences }
          : {}),
      },
      providers: plan.selectedProviders,
      policy: exec.effectivePolicy,
      ...(input.llm ? { llm: input.llm } : {}),
      ...(exec.verificationPolicy
        ? {
            verification: exec.verificationPolicy,
            publicationVerifier: exec.publicationVerifier,
          }
        : {}),
      ...(op.callContext?.signal ? { signal: op.callContext.signal } : {}),
      clock: params.clock,
      assembly: {
        executionConfig: params.executionConfig,
        providers: plan.mergedOptions,
        llm: plan.llmConfig,
        env: params.directEnv,
        gatewayClient: exec.gatewayClient,
        gatewayDeps: params.gatewayDeps,
        providerDeps: params.providerDeps,
        llmFetch: params.llmFetch,
        selectedProviderIds: plan.selectedProviders,
      },
      guardSecrets: op.secrets,
    });
  } catch (error) {
    const interrupted = mapLifecycleInterruption(
      error,
      op.lifecycle,
      op.callContext?.signal,
      {
        cancelled: "Search was cancelled.",
        timeout: "Search exceeded configured lifecycle deadline.",
      },
    );
    if (interrupted) throw interrupted;
    if (error instanceof GatewayClientError) {
      throw mapGatewayClientError(error, op.secrets);
    }
    if (error instanceof AgentRuntimeError) throw error;
    throw new AgentRuntimeError({
      code: "EXECUTION_FAILED",
      message: redactSecretText(
        error instanceof Error ? error.message : "Search execution failed.",
        op.secrets,
      ),
    });
  }
}
