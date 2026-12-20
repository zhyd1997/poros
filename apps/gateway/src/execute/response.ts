import {
  GATEWAY_LIMITS,
  containsAnySecret,
  expandExecuteResponseSchema,
  sanitizeOpportunitiesForGateway,
  searchExecuteResponseSchema,
  type ExpandExecuteResponse,
  type GatewayOperation,
  type SearchExecuteResponse,
} from "@workspace/gateway-contracts";
import type {
  dispatchExpandAttempt,
  dispatchSearchAttempt,
} from "./dispatch.js";
import type { Context } from "hono";
import { jsonGatewayError } from "../http-error.js";
import { emitGatewayLog } from "../observability/logger.js";
import type { QuotaService } from "../quota/service.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import { mapPrimaryProviderError } from "./errors.js";
import { recordExecuteOutcome } from "./quota.js";

function successResponse(serialized: string, requestId: string): Response {
  return new Response(serialized, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "X-Request-Id": requestId,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function failValidatedUpstream(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly quotaService: QuotaService;
  readonly requestId: string;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly requestScope?: string;
  readonly quotaUnits: number;
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
  readonly message: string;
  readonly usage: {
    readonly upstreamDispatched: boolean;
    readonly requests: number;
    readonly retries: number;
  };
  readonly upstreamRequests: number;
  readonly event: string;
}): Promise<Response> {
  await recordExecuteOutcome(
    params.quotaService,
    params.requestId,
    "failed_upstream",
  );
  return jsonGatewayError(params.c, {
    code: "UPSTREAM_INVALID_RESPONSE",
    message: params.message,
    retryable: false,
    source: "upstream",
    ...(params.requestScope !== undefined
      ? { scope: params.requestScope }
      : {}),
    timeoutMs: params.effectiveTimeoutMs,
    upstreamDurationMs: params.upstreamDurationMs,
    usage: params.usage,
    provider: params.providerId,
    operation: params.operation,
    quotaUnits: params.quotaUnits,
    upstreamRequests: params.upstreamRequests,
    event: params.event,
    logSink: params.deps.logSink,
    now: params.deps.now,
  });
}

function logExecuteSuccess(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly requestId: string;
  readonly principalId: string;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly durationMs: number;
  readonly upstreamDurationMs: number;
  readonly effectiveTimeoutMs: number;
  readonly quotaUnits: number;
  readonly upstreamRequests: number;
  readonly retryCount?: number;
  readonly opportunityCount?: number;
}): void {
  emitGatewayLog(
    {
      event: "gateway.execute",
      requestId: params.requestId,
      ...(params.c.get("correlationId")
        ? { correlationId: params.c.get("correlationId") }
        : {}),
      principalId: params.principalId,
      provider: params.providerId,
      operation: params.operation,
      status: 200,
      durationMs: params.durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: params.quotaUnits,
      upstreamRequests: params.upstreamRequests,
      ...(params.retryCount !== undefined
        ? { retryCount: params.retryCount }
        : {}),
      ...(params.opportunityCount !== undefined
        ? { opportunityCount: params.opportunityCount }
        : {}),
    },
    params.deps.logSink,
  );
}

export async function translateSearchResponse(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly quotaService: QuotaService;
  readonly requestId: string;
  readonly principalId: string;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly requestScope?: string;
  readonly page: Awaited<ReturnType<typeof dispatchSearchAttempt>>;
  readonly secretMaterial: readonly string[];
  readonly quotaUnits: number;
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
  readonly timeoutAborted: boolean;
  readonly clientAborted: boolean;
  readonly now: () => Date;
}): Promise<Response> {
  const sanitized = sanitizeOpportunitiesForGateway(
    params.page.opportunities,
    params.secretMaterial,
  );
  const safeNextCursor =
    params.page.nextCursor !== null &&
    !containsAnySecret(params.page.nextCursor, params.secretMaterial)
      ? params.page.nextCursor
      : null;
  const safeErrors = params.page.errors.map((issue) => ({
    provider: issue.provider,
    code: issue.code,
    message: "Provider " + issue.code,
    retryable: issue.retryable,
    ...(issue.retryAfterMs !== undefined
      ? { retryAfterMs: issue.retryAfterMs }
      : {}),
    ...(issue.scope !== undefined
      ? { scope: issue.scope }
      : params.requestScope !== undefined
        ? { scope: params.requestScope }
        : {}),
  }));
  if (sanitized.redactedCount > 0) {
    if (!safeErrors.some((error) => error.code === "invalid-response")) {
      safeErrors.push({
        provider: params.providerId,
        code: "invalid-response",
        message: "Provider invalid-response",
        retryable: false,
        ...(params.requestScope !== undefined
          ? { scope: params.requestScope }
          : {}),
      });
    }
  }

  if (
    sanitized.opportunities.length === 0 &&
    safeErrors.length > 0 &&
    safeNextCursor === null
  ) {
    await recordExecuteOutcome(
      params.quotaService,
      params.requestId,
      "failed_upstream",
    );
    const primary = safeErrors[0]!;
    const mapped = mapPrimaryProviderError({
      code: primary.code,
      retryable: primary.retryable,
      retryAfterMs: primary.retryAfterMs,
      upstreamRequests: params.page.usage.requests,
      retries: params.page.usage.retries,
      serverTimedOut: params.timeoutAborted,
      clientAborted: params.clientAborted,
    });
    return jsonGatewayError(params.c, {
      code: mapped.gatewayCode,
      message: mapped.message,
      retryable: mapped.retryable,
      retryAfterMs: mapped.retryAfterMs,
      source: mapped.source,
      scope: primary.scope ?? params.requestScope,
      ...(mapped.gatewayCode === "PROVIDER_TIMEOUT"
        ? { timeoutStage: "upstream_provider" as const }
        : {}),
      timeoutMs: params.effectiveTimeoutMs,
      upstreamDurationMs: params.upstreamDurationMs,
      usage: mapped.usage,
      provider: params.providerId,
      operation: params.operation,
      quotaUnits: params.quotaUnits,
      upstreamRequests: params.page.usage.requests,
      event: "gateway.execute.upstream_error",
      logSink: params.deps.logSink,
      now: params.deps.now,
    });
  }

  const durationMs = Math.max(
    0,
    params.now().getTime() - params.c.get("startedAtMs"),
  );
  const responseEnvelope: SearchExecuteResponse = {
    requestId: params.requestId,
    provider: params.providerId,
    operation: "search",
    data: {
      opportunities: sanitized.opportunities,
      nextCursor: safeNextCursor,
      errors: safeErrors,
      usage: params.page.usage,
      ...(Object.keys(sanitized.searchableContents).length > 0
        ? { searchableContents: sanitized.searchableContents }
        : {}),
    },
    metadata: {
      durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: params.quotaUnits,
    },
  };

  const validatedResponse =
    searchExecuteResponseSchema.safeParse(responseEnvelope);
  if (
    !validatedResponse.success ||
    containsAnySecret(validatedResponse.data, params.secretMaterial)
  ) {
    return failValidatedUpstream({
      ...params,
      message: "Provider response failed Gateway output validation.",
      usage: {
        upstreamDispatched: params.page.usage.requests > 0,
        requests: params.page.usage.requests,
        retries: params.page.usage.retries,
      },
      upstreamRequests: params.page.usage.requests,
      event: "gateway.execute.invalid_output",
    });
  }

  const serialized = JSON.stringify(validatedResponse.data);
  const serializedBytes = new TextEncoder().encode(serialized).byteLength;
  if (serializedBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
    return failValidatedUpstream({
      ...params,
      message: "Provider response exceeded Gateway response size limit.",
      usage: {
        upstreamDispatched: params.page.usage.requests > 0,
        requests: params.page.usage.requests,
        retries: params.page.usage.retries,
      },
      upstreamRequests: params.page.usage.requests,
      event: "gateway.execute.response_too_large",
    });
  }

  await recordExecuteOutcome(
    params.quotaService,
    params.requestId,
    "completed",
  );
  logExecuteSuccess({
    c: params.c,
    deps: params.deps,
    requestId: params.requestId,
    principalId: params.principalId,
    providerId: params.providerId,
    operation: params.operation,
    durationMs,
    upstreamDurationMs: params.upstreamDurationMs,
    effectiveTimeoutMs: params.effectiveTimeoutMs,
    quotaUnits: params.quotaUnits,
    upstreamRequests: params.page.usage.requests,
    retryCount: params.page.usage.retries,
    opportunityCount: sanitized.opportunities.length,
  });
  return successResponse(serialized, params.requestId);
}

export async function translateExpandResponse(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly quotaService: QuotaService;
  readonly requestId: string;
  readonly principalId: string;
  readonly providerId: string;
  readonly operation: GatewayOperation;
  readonly expanded: Awaited<ReturnType<typeof dispatchExpandAttempt>>;
  readonly secretMaterial: readonly string[];
  readonly quotaUnits: number;
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
  readonly now: () => Date;
}): Promise<Response> {
  const safeQueries = params.expanded.queries.filter(
    (query) => !containsAnySecret(query, params.secretMaterial),
  );
  const safeUsage =
    params.expanded.usage !== undefined &&
    !containsAnySecret(params.expanded.usage, params.secretMaterial)
      ? params.expanded.usage
      : undefined;
  const durationMs = Math.max(
    0,
    params.now().getTime() - params.c.get("startedAtMs"),
  );
  const responseEnvelope: ExpandExecuteResponse = {
    requestId: params.requestId,
    provider: params.providerId,
    operation: "expand",
    data: {
      queries: safeQueries,
      ...(safeUsage !== undefined ? { usage: safeUsage } : {}),
    },
    metadata: {
      durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: params.quotaUnits,
    },
  };

  const validatedExpand =
    expandExecuteResponseSchema.safeParse(responseEnvelope);
  if (
    !validatedExpand.success ||
    containsAnySecret(validatedExpand.data, params.secretMaterial)
  ) {
    return failValidatedUpstream({
      ...params,
      message: "LLM expansion response failed Gateway output validation.",
      usage: { upstreamDispatched: true, requests: 1, retries: 0 },
      upstreamRequests: 1,
      event: "gateway.execute.invalid_output",
    });
  }

  const serializedExpand = JSON.stringify(validatedExpand.data);
  const serializedExpandBytes = new TextEncoder().encode(
    serializedExpand,
  ).byteLength;
  if (serializedExpandBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
    return failValidatedUpstream({
      ...params,
      message: "LLM response exceeded Gateway response size limit.",
      usage: { upstreamDispatched: true, requests: 1, retries: 0 },
      upstreamRequests: 1,
      event: "gateway.execute.response_too_large",
    });
  }

  await recordExecuteOutcome(
    params.quotaService,
    params.requestId,
    "completed",
  );
  logExecuteSuccess({
    c: params.c,
    deps: params.deps,
    requestId: params.requestId,
    principalId: params.principalId,
    providerId: params.providerId,
    operation: params.operation,
    durationMs,
    upstreamDurationMs: params.upstreamDurationMs,
    effectiveTimeoutMs: params.effectiveTimeoutMs,
    quotaUnits: params.quotaUnits,
    upstreamRequests: 1,
  });
  return successResponse(serializedExpand, params.requestId);
}
