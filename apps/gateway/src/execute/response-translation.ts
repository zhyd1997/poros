import type { SearchError, SearchProvider } from "@workspace/core";
import {
  containsAnySecret,
  expandExecuteResponseSchema,
  sanitizeOpportunitiesForGateway,
  searchExecuteResponseSchema,
  type ExpandExecuteResponse,
  type SearchExecuteResponse,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { jsonGatewayError } from "../http-error.js";
import { emitGatewayLog } from "../observability/logger.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import { jsonSuccessResponse, validateSerializedEnvelope } from "./envelope.js";
import { mapPrimaryProviderError } from "./error-mapping.js";
import type { ParsedExecuteContext } from "./parse-request.js";
import type { QuotaReservationHandle } from "./quota.js";

function sanitizeSearchErrors(
  errors: readonly SearchError[],
  providerId: string,
  requestScope: string | undefined,
  redactedCount: number,
) {
  const safeErrors = errors.map((issue) => ({
    provider: issue.provider,
    code: issue.code,
    message: "Provider " + issue.code,
    retryable: issue.retryable,
    ...(issue.retryAfterMs !== undefined
      ? { retryAfterMs: issue.retryAfterMs }
      : {}),
    ...(issue.scope !== undefined
      ? { scope: issue.scope }
      : requestScope !== undefined
        ? { scope: requestScope }
        : {}),
  }));
  if (
    redactedCount > 0 &&
    !safeErrors.some((e) => e.code === "invalid-response")
  ) {
    safeErrors.push({
      provider: providerId,
      code: "invalid-response",
      message: "Provider invalid-response",
      retryable: false,
      ...(requestScope !== undefined ? { scope: requestScope } : {}),
    });
  }
  return safeErrors;
}

type SearchPageResult = Awaited<ReturnType<SearchProvider["searchPage"]>>;

async function buildTotalSearchFailureResponse(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly quota: QuotaReservationHandle;
  readonly primary: ReturnType<typeof sanitizeSearchErrors>[number];
  readonly page: SearchPageResult;
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
  readonly serverTimedOut: boolean;
}): Promise<Response> {
  await params.quota.markOutcome("failed_upstream");
  const mapped = mapPrimaryProviderError({
    code: params.primary.code,
    retryable: params.primary.retryable,
    retryAfterMs: params.primary.retryAfterMs,
    upstreamRequests: params.page.usage.requests,
    retries: params.page.usage.retries,
    serverTimedOut: params.serverTimedOut,
    clientAborted: params.c.req.raw.signal.aborted,
  });
  const timeoutExtra =
    mapped.gatewayCode === "PROVIDER_TIMEOUT"
      ? { timeoutStage: "upstream_provider" as const }
      : {};
  return jsonGatewayError(params.c, {
    code: mapped.gatewayCode,
    message: mapped.message,
    retryable: mapped.retryable,
    retryAfterMs: mapped.retryAfterMs,
    source: mapped.source,
    scope: params.primary.scope ?? params.ctx.requestScope,
    ...timeoutExtra,
    timeoutMs: params.effectiveTimeoutMs,
    upstreamDurationMs: params.upstreamDurationMs,
    usage: mapped.usage,
    provider: params.ctx.providerId,
    operation: params.ctx.operation,
    quotaUnits: params.quota.quotaUnits,
    upstreamRequests: params.page.usage.requests,
    event: "gateway.execute.upstream_error",
    logSink: params.deps.logSink,
    now: params.deps.now,
  });
}

async function finalizeSearchSuccess(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly quota: QuotaReservationHandle;
  readonly serialized: string;
  readonly durationMs: number;
  readonly upstreamDurationMs: number;
  readonly effectiveTimeoutMs: number;
  readonly page: SearchPageResult;
  readonly opportunityCount: number;
  readonly errorCount: number;
}): Promise<Response> {
  await params.quota.markOutcome("completed");
  const corr = params.c.get("correlationId");
  emitGatewayLog(
    {
      event: "gateway.execute",
      requestId: params.ctx.requestId,
      ...(corr ? { correlationId: corr } : {}),
      principalId: params.ctx.principal.id,
      provider: params.ctx.providerId,
      operation: params.ctx.operation,
      status: 200,
      durationMs: params.durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: params.quota.quotaUnits,
      upstreamRequests: params.page.usage.requests,
      retryCount: params.page.usage.retries,
      opportunityCount: params.opportunityCount,
      ...(params.errorCount > 0 ? { errorCount: params.errorCount } : {}),
    },
    params.deps.logSink,
    params.c.env,
  );
  return jsonSuccessResponse(params.ctx.requestId, params.serialized);
}

function buildSearchEnvelope(params: {
  readonly ctx: ParsedExecuteContext;
  readonly quota: QuotaReservationHandle;
  readonly sanitized: ReturnType<typeof sanitizeOpportunitiesForGateway>;
  readonly safeNextCursor: string | null;
  readonly safeErrors: ReturnType<typeof sanitizeSearchErrors>;
  readonly page: SearchPageResult;
  readonly durationMs: number;
  readonly upstreamDurationMs: number;
  readonly effectiveTimeoutMs: number;
}): SearchExecuteResponse {
  const { sanitized, page, quota, ctx } = params;
  return {
    requestId: ctx.requestId,
    provider: ctx.providerId,
    operation: "search",
    data: {
      opportunities: sanitized.opportunities,
      ...(page.seeds ? { seeds: page.seeds } : {}),
      ...(page.observations ? { observations: page.observations } : {}),
      ...(page.upstreamTotal !== undefined
        ? { upstreamTotal: page.upstreamTotal }
        : {}),
      nextCursor: params.safeNextCursor,
      errors: params.safeErrors,
      usage: page.usage,
      ...(Object.keys(sanitized.searchableContents).length > 0
        ? { searchableContents: sanitized.searchableContents }
        : {}),
    },
    metadata: {
      durationMs: params.durationMs,
      upstreamDurationMs: params.upstreamDurationMs,
      timeoutMs: params.effectiveTimeoutMs,
      quotaUnits: quota.quotaUnits,
    },
  };
}

export async function translateSearchResponse(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly quota: QuotaReservationHandle;
  readonly page: SearchPageResult;
  readonly secretMaterial: readonly string[];
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
  readonly serverTimedOut: boolean;
}): Promise<Response> {
  const { c, ctx, quota, page, effectiveTimeoutMs, upstreamDurationMs } =
    params;
  const sanitized = sanitizeOpportunitiesForGateway(
    page.opportunities,
    params.secretMaterial,
  );
  const safeNextCursor =
    page.nextCursor !== null &&
    !containsAnySecret(page.nextCursor, params.secretMaterial)
      ? page.nextCursor
      : null;
  const safeErrors = sanitizeSearchErrors(
    page.errors,
    ctx.providerId,
    ctx.requestScope,
    sanitized.redactedCount,
  );
  if (
    !page.observations?.length &&
    sanitized.opportunities.length === 0 &&
    safeErrors.length > 0 &&
    safeNextCursor === null
  ) {
    return buildTotalSearchFailureResponse({
      ...params,
      primary: safeErrors[0]!,
    });
  }
  const durationMs = Math.max(0, ctx.now().getTime() - c.get("startedAtMs"));
  const envelope = buildSearchEnvelope({
    ctx,
    quota,
    sanitized,
    safeNextCursor,
    safeErrors,
    page,
    durationMs,
    upstreamDurationMs,
    effectiveTimeoutMs,
  });
  const checked = await validateSerializedEnvelope({
    ...params,
    schema: searchExecuteResponseSchema,
    envelope,
    usage: {
      upstreamDispatched: page.usage.requests > 0,
      requests: page.usage.requests,
      retries: page.usage.retries,
    },
    invalidMessage: "Provider response failed Gateway output validation.",
    tooLargeMessage: "Provider response exceeded Gateway response size limit.",
  });
  if ("response" in checked) return checked.response;
  return finalizeSearchSuccess({
    ...params,
    serialized: checked.serialized,
    durationMs,
    opportunityCount: sanitized.opportunities.length,
    errorCount: safeErrors.length,
  });
}

export async function translateExpandResponse(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly quota: QuotaReservationHandle;
  readonly expanded: { readonly queries: string[]; readonly usage?: unknown };
  readonly secretMaterial: readonly string[];
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
}): Promise<Response> {
  const { c, deps, ctx, quota, effectiveTimeoutMs, upstreamDurationMs } =
    params;
  const safeQueries = params.expanded.queries.filter(
    (q) => !containsAnySecret(q, params.secretMaterial),
  );
  const safeUsage =
    params.expanded.usage !== undefined &&
    !containsAnySecret(params.expanded.usage, params.secretMaterial)
      ? params.expanded.usage
      : undefined;
  const durationMs = Math.max(0, ctx.now().getTime() - c.get("startedAtMs"));
  const envelope: ExpandExecuteResponse = {
    requestId: ctx.requestId,
    provider: ctx.providerId,
    operation: "expand",
    data: {
      queries: safeQueries,
      ...(safeUsage !== undefined
        ? { usage: safeUsage as ExpandExecuteResponse["data"]["usage"] }
        : {}),
    },
    metadata: {
      durationMs,
      upstreamDurationMs,
      timeoutMs: effectiveTimeoutMs,
      quotaUnits: quota.quotaUnits,
    },
  };
  const checked = await validateSerializedEnvelope({
    ...params,
    schema: expandExecuteResponseSchema,
    envelope,
    usage: { upstreamDispatched: true, requests: 1, retries: 0 },
    invalidMessage: "LLM expansion response failed Gateway output validation.",
    tooLargeMessage: "LLM response exceeded Gateway response size limit.",
  });
  if ("response" in checked) return checked.response;
  await quota.markOutcome("completed");
  const corr = c.get("correlationId");
  emitGatewayLog(
    {
      event: "gateway.execute",
      requestId: ctx.requestId,
      ...(corr ? { correlationId: corr } : {}),
      principalId: ctx.principal.id,
      provider: ctx.providerId,
      operation: ctx.operation,
      status: 200,
      durationMs,
      upstreamDurationMs,
      timeoutMs: effectiveTimeoutMs,
      quotaUnits: quota.quotaUnits,
      upstreamRequests: 1,
    },
    deps.logSink,
    c.env,
  );
  return jsonSuccessResponse(ctx.requestId, checked.serialized);
}
