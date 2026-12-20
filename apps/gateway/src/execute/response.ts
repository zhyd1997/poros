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
    await recordExecuteOutcome(
      params.quotaService,
      params.requestId,
      "failed_upstream",
    );
    return jsonGatewayError(params.c, {
      code: "UPSTREAM_INVALID_RESPONSE",
      message: "Provider response failed Gateway output validation.",
      retryable: false,
      source: "upstream",
      scope: params.requestScope,
      timeoutMs: params.effectiveTimeoutMs,
      upstreamDurationMs: params.upstreamDurationMs,
      usage: {
        upstreamDispatched: params.page.usage.requests > 0,
        requests: params.page.usage.requests,
        retries: params.page.usage.retries,
      },
      provider: params.providerId,
      operation: params.operation,
      quotaUnits: params.quotaUnits,
      upstreamRequests: params.page.usage.requests,
      event: "gateway.execute.invalid_output",
      logSink: params.deps.logSink,
      now: params.deps.now,
    });
  }

  const serialized = JSON.stringify(validatedResponse.data);
  const serializedBytes = new TextEncoder().encode(serialized).byteLength;
  if (serializedBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
    await recordExecuteOutcome(
      params.quotaService,
      params.requestId,
      "failed_upstream",
    );
    return jsonGatewayError(params.c, {
      code: "UPSTREAM_INVALID_RESPONSE",
      message: "Provider response exceeded Gateway response size limit.",
      retryable: false,
      source: "upstream",
      scope: params.requestScope,
      timeoutMs: params.effectiveTimeoutMs,
      upstreamDurationMs: params.upstreamDurationMs,
      usage: {
        upstreamDispatched: params.page.usage.requests > 0,
        requests: params.page.usage.requests,
        retries: params.page.usage.retries,
      },
      provider: params.providerId,
      operation: params.operation,
      quotaUnits: params.quotaUnits,
      upstreamRequests: params.page.usage.requests,
      event: "gateway.execute.response_too_large",
      logSink: params.deps.logSink,
      now: params.deps.now,
    });
  }

  await recordExecuteOutcome(
    params.quotaService,
    params.requestId,
    "completed",
  );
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
      durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: params.quotaUnits,
      upstreamRequests: params.page.usage.requests,
      retryCount: params.page.usage.retries,
      opportunityCount: sanitized.opportunities.length,
    },
    params.deps.logSink,
  );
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
    await recordExecuteOutcome(
      params.quotaService,
      params.requestId,
      "failed_upstream",
    );
    return jsonGatewayError(params.c, {
      code: "UPSTREAM_INVALID_RESPONSE",
      message: "LLM expansion response failed Gateway output validation.",
      retryable: false,
      source: "upstream",
      timeoutMs: params.effectiveTimeoutMs,
      upstreamDurationMs: params.upstreamDurationMs,
      usage: { upstreamDispatched: true, requests: 1, retries: 0 },
      provider: params.providerId,
      operation: params.operation,
      quotaUnits: params.quotaUnits,
      upstreamRequests: 1,
      event: "gateway.execute.invalid_output",
      logSink: params.deps.logSink,
      now: params.deps.now,
    });
  }

  const serializedExpand = JSON.stringify(validatedExpand.data);
  const serializedExpandBytes = new TextEncoder().encode(
    serializedExpand,
  ).byteLength;
  if (serializedExpandBytes > GATEWAY_LIMITS.maxResponseBodyBytes) {
    await recordExecuteOutcome(
      params.quotaService,
      params.requestId,
      "failed_upstream",
    );
    return jsonGatewayError(params.c, {
      code: "UPSTREAM_INVALID_RESPONSE",
      message: "LLM response exceeded Gateway response size limit.",
      retryable: false,
      source: "upstream",
      timeoutMs: params.effectiveTimeoutMs,
      upstreamDurationMs: params.upstreamDurationMs,
      usage: { upstreamDispatched: true, requests: 1, retries: 0 },
      provider: params.providerId,
      operation: params.operation,
      quotaUnits: params.quotaUnits,
      upstreamRequests: 1,
      event: "gateway.execute.response_too_large",
      logSink: params.deps.logSink,
      now: params.deps.now,
    });
  }

  await recordExecuteOutcome(
    params.quotaService,
    params.requestId,
    "completed",
  );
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
      durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: params.quotaUnits,
      upstreamRequests: 1,
    },
    params.deps.logSink,
  );
  return successResponse(serializedExpand, params.requestId);
}
