import { GATEWAY_LIMITS, normalizeSecrets } from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { providerMaxTimeoutFor } from "../config.js";
import type { ProviderCredentials } from "../credentials/resolver.js";
import { jsonGatewayError } from "../http-error.js";
import {
  instantiateGatewayQueryExpander,
  instantiateGatewaySearchProvider,
} from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import { mapLlmError } from "./error-mapping.js";
import type { ParsedExecuteContext } from "./parse-request.js";
import type { QuotaReservationHandle } from "./quota.js";
import {
  translateExpandResponse,
  translateSearchResponse,
} from "./response-translation.js";

function computeEffectiveTimeoutMs(
  c: Context<GatewayAppEnv>,
  ctx: ParsedExecuteContext,
): number {
  const ceiling = providerMaxTimeoutFor(c.get("runtimeConfig"), ctx.providerId);
  const requested =
    ctx.execRequest.operation === "search"
      ? ctx.execRequest.input.timeoutMs
      : undefined;
  return Math.max(100, Math.min(ceiling, requested ?? ceiling));
}

function createExecutionSignal(
  c: Context<GatewayAppEnv>,
  ctx: ParsedExecuteContext,
  timeoutSignal: AbortSignal,
): AbortSignal {
  const remaining = ctx.delegation
    ? ctx.delegation.exp - ctx.now().getTime()
    : undefined;
  if (remaining === undefined) {
    return AbortSignal.any([c.req.raw.signal, timeoutSignal]);
  }
  const delegationSignal =
    remaining <= 0 ? AbortSignal.abort() : AbortSignal.timeout(remaining);
  return AbortSignal.any([delegationSignal, c.req.raw.signal, timeoutSignal]);
}

async function runOperation(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly credentials: ProviderCredentials;
  readonly quota: QuotaReservationHandle;
  readonly executionSignal: AbortSignal;
  readonly effectiveTimeoutMs: number;
  readonly upstreamStartedAtMs: number;
  readonly serverTimedOut: () => boolean;
}): Promise<Response> {
  const { c, deps, ctx, credentials, quota, effectiveTimeoutMs } = params;
  const { execRequest, providerId, now } = ctx;
  const fetchImpl = deps.fetch ?? fetch;
  const secretMaterial = normalizeSecrets([
    ...Object.values(credentials.values),
    c.get("rawToken"),
  ]);
  if (execRequest.operation === "search") {
    const adapter = instantiateGatewaySearchProvider({
      providerId,
      options: execRequest.input.options,
      credentials,
      fetchImpl,
      now,
    });
    const page = await adapter.searchPage(execRequest.input.query, {
      cursor: execRequest.input.cursor,
      followUp: execRequest.input.followUp,
      limit: Math.min(execRequest.input.limit, GATEWAY_LIMITS.maxPageSize),
      signal: params.executionSignal,
      timeoutMs: effectiveTimeoutMs,
      ...(execRequest.input.unit !== undefined
        ? { unit: execRequest.input.unit }
        : {}),
    });
    return translateSearchResponse({
      c,
      deps,
      ctx,
      quota,
      page,
      secretMaterial,
      effectiveTimeoutMs,
      upstreamDurationMs: Math.max(
        0,
        now().getTime() - params.upstreamStartedAtMs,
      ),
      serverTimedOut: params.serverTimedOut(),
    });
  }
  const expander = instantiateGatewayQueryExpander({
    config: c.get("runtimeConfig"),
    model: execRequest.input.model,
    credentials,
    fetchImpl,
  });
  const expanded = await expander.expand(execRequest.input.query, {
    model: execRequest.input.model,
    signal: params.executionSignal,
  });
  return translateExpandResponse({
    c,
    deps,
    ctx,
    quota,
    expanded,
    secretMaterial,
    effectiveTimeoutMs,
    upstreamDurationMs: Math.max(
      0,
      now().getTime() - params.upstreamStartedAtMs,
    ),
  });
}

/**
 * Single upstream dispatch owner per execution attempt: enforces the bounded
 * per-provider timeout and delegation deadline, runs either search or expand,
 * and ensures quota outcome finalization and timer cleanup on every exit path.
 */
export async function dispatchUpstreamExecution(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly credentials: ProviderCredentials;
  readonly quota: QuotaReservationHandle;
}): Promise<Response> {
  const { c, deps, ctx, quota } = params;
  const effectiveTimeoutMs = computeEffectiveTimeoutMs(c, ctx);
  const timeoutController = new AbortController();
  const timer = setTimeout(() => timeoutController.abort(), effectiveTimeoutMs);
  const executionSignal = createExecutionSignal(
    c,
    ctx,
    timeoutController.signal,
  );
  const upstreamStartedAtMs = ctx.now().getTime();
  try {
    return await runOperation({
      ...params,
      executionSignal,
      effectiveTimeoutMs,
      upstreamStartedAtMs,
      serverTimedOut: () => timeoutController.signal.aborted,
    });
  } catch (error) {
    await quota.markOutcome("failed_upstream");
    const mapped = mapLlmError(
      error,
      timeoutController.signal.aborted,
      c.req.raw.signal.aborted,
    );
    const timeoutExtra =
      mapped.gatewayCode === "PROVIDER_TIMEOUT"
        ? { timeoutStage: "upstream_provider" as const }
        : {};
    return jsonGatewayError(c, {
      code: mapped.gatewayCode,
      message: mapped.message,
      retryable: mapped.retryable,
      retryAfterMs: mapped.retryAfterMs,
      source: mapped.source,
      scope: ctx.requestScope,
      ...timeoutExtra,
      timeoutMs: effectiveTimeoutMs,
      upstreamDurationMs: Math.max(
        0,
        ctx.now().getTime() - upstreamStartedAtMs,
      ),
      usage: mapped.usage,
      provider: ctx.providerId,
      operation: ctx.operation,
      quotaUnits: quota.quotaUnits,
      upstreamRequests:
        mapped.usage.requests ?? (mapped.usage.upstreamDispatched ? 1 : 0),
      event: "gateway.execute.failed",
      logSink: deps.logSink,
      now: deps.now,
    });
  } finally {
    clearTimeout(timer);
  }
}
