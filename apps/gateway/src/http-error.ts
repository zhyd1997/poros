import {
  gatewayErrorHttpStatus,
  type GatewayErrorCode,
  type GatewayErrorEnvelope,
  type GatewayErrorSource,
  type GatewayErrorUsage,
  type GatewayOperation,
  type GatewayTimeoutStage,
} from "@workspace/gateway-contracts";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { emitGatewayLog, type GatewayLogSink } from "./observability/logger.js";
import type { GatewayAppEnv } from "./types.js";

export interface ErrorResponseOptions {
  readonly code: GatewayErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number;
  readonly source?: GatewayErrorSource;
  readonly scope?: string;
  readonly timeoutStage?: GatewayTimeoutStage;
  readonly timeoutMs?: number;
  readonly upstreamDurationMs?: number;
  readonly usage?: GatewayErrorUsage;
  readonly statusOverride?: ContentfulStatusCode;
  readonly event?: string;
  readonly provider?: string;
  readonly operation?: GatewayOperation;
  readonly quotaUnits?: number;
  readonly upstreamRequests?: number;
  readonly logSink?: GatewayLogSink;
  readonly now?: () => Date;
}

export function jsonGatewayError(
  c: Context<GatewayAppEnv>,
  options: ErrorResponseOptions,
): Response {
  const requestId = c.get("requestId") ?? crypto.randomUUID();
  const status = (options.statusOverride ??
    gatewayErrorHttpStatus(options.code)) as ContentfulStatusCode;
  const retryable = options.retryable ?? false;

  const envelope: GatewayErrorEnvelope = {
    requestId,
    error: {
      code: options.code,
      message: options.message,
      retryable,
      ...(options.retryAfterMs !== undefined
        ? { retryAfterMs: options.retryAfterMs }
        : {}),
      ...(options.source !== undefined ? { source: options.source } : {}),
      ...(options.provider !== undefined ? { provider: options.provider } : {}),
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.timeoutStage !== undefined
        ? { timeoutStage: options.timeoutStage }
        : {}),
      ...(options.usage !== undefined ? { usage: options.usage } : {}),
    },
  };

  if (options.retryAfterMs !== undefined && options.retryAfterMs > 0) {
    c.header(
      "Retry-After",
      String(Math.max(1, Math.ceil(options.retryAfterMs / 1000))),
    );
  }
  c.header("X-Request-Id", requestId);
  c.header("Cache-Control", "no-store");

  const startedAtMs = c.get("startedAtMs");
  const nowMs = (options.now?.() ?? new Date()).getTime();
  const durationMs =
    typeof startedAtMs === "number" ? Math.max(0, nowMs - startedAtMs) : 0;

  emitGatewayLog(
    {
      event: options.event ?? "gateway.error",
      requestId,
      ...(c.get("correlationId")
        ? { correlationId: c.get("correlationId") }
        : {}),
      principalId: c.get("principal")?.id,
      provider: options.provider,
      operation: options.operation,
      status,
      errorCode: options.code,
      durationMs,
      upstreamDurationMs: options.upstreamDurationMs,
      timeoutMs: options.timeoutMs,
      timeoutStage: options.timeoutStage,
      quotaUnits: options.quotaUnits,
      upstreamRequests: options.upstreamRequests,
      retryCount: options.usage?.retries,
    },
    options.logSink,
    c.env,
  );

  return c.json(envelope, status);
}
