import {
  GATEWAY_LIMITS,
  containsAnySecret,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { jsonGatewayError } from "../http-error.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import type { ParsedExecuteContext } from "./parse-request.js";
import type { QuotaReservationHandle } from "./quota.js";

export function jsonSuccessResponse(
  requestId: string,
  serialized: string,
): Response {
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

export async function validateSerializedEnvelope(params: {
  readonly c: Context<GatewayAppEnv>;
  readonly deps: GatewayRuntimeDeps;
  readonly ctx: ParsedExecuteContext;
  readonly quota: QuotaReservationHandle;
  readonly schema: {
    safeParse: (
      v: unknown,
    ) => { success: true; data: unknown } | { success: false };
  };
  readonly envelope: unknown;
  readonly secretMaterial: readonly string[];
  readonly effectiveTimeoutMs: number;
  readonly upstreamDurationMs: number;
  readonly usage: {
    upstreamDispatched: boolean;
    requests: number;
    retries: number;
  };
  readonly invalidMessage: string;
  readonly tooLargeMessage: string;
}): Promise<{ serialized: string } | { response: Response }> {
  const validated = params.schema.safeParse(params.envelope);
  if (
    !validated.success ||
    containsAnySecret(validated.data, params.secretMaterial)
  ) {
    await params.quota.markOutcome("failed_upstream");
    return {
      response: jsonGatewayError(params.c, {
        code: "UPSTREAM_INVALID_RESPONSE",
        message: params.invalidMessage,
        retryable: false,
        source: "upstream",
        scope: params.ctx.requestScope,
        timeoutMs: params.effectiveTimeoutMs,
        upstreamDurationMs: params.upstreamDurationMs,
        usage: params.usage,
        provider: params.ctx.providerId,
        operation: params.ctx.operation,
        quotaUnits: params.quota.quotaUnits,
        upstreamRequests: params.usage.requests,
        event: "gateway.execute.invalid_output",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
  const serialized = JSON.stringify(validated.data);
  if (
    new TextEncoder().encode(serialized).byteLength >
    GATEWAY_LIMITS.maxResponseBodyBytes
  ) {
    await params.quota.markOutcome("failed_upstream");
    return {
      response: jsonGatewayError(params.c, {
        code: "UPSTREAM_INVALID_RESPONSE",
        message: params.tooLargeMessage,
        retryable: false,
        source: "upstream",
        scope: params.ctx.requestScope,
        timeoutMs: params.effectiveTimeoutMs,
        upstreamDurationMs: params.upstreamDurationMs,
        usage: params.usage,
        provider: params.ctx.providerId,
        operation: params.ctx.operation,
        quotaUnits: params.quota.quotaUnits,
        upstreamRequests: params.usage.requests,
        event: "gateway.execute.response_too_large",
        logSink: params.deps.logSink,
        now: params.deps.now,
      }),
    };
  }
  return { serialized };
}
