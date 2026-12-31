import type {
  GatewayErrorCode,
  GatewayOperation,
  GatewayTimeoutStage,
} from "@workspace/gateway-contracts";
import {
  createLogger,
  resolveWorkerLogLevel,
  toDurationMs,
  type LogFields,
  type LogSeverity,
} from "@workspace/logger";
import { resolveGatewayIdentity } from "../identity.js";

export interface GatewayLogRecord {
  readonly event: string;
  readonly requestId: string;
  readonly correlationId?: string;
  readonly principalId?: string;
  readonly provider?: string;
  readonly operation?: GatewayOperation;
  readonly status: number;
  readonly errorCode?: GatewayErrorCode;
  readonly durationMs: number;
  readonly upstreamDurationMs?: number;
  readonly timeoutMs?: number;
  readonly timeoutStage?: GatewayTimeoutStage;
  readonly quotaUnits?: number;
  readonly upstreamRequests?: number;
  readonly retryCount?: number;
  readonly opportunityCount?: number;
  readonly errorCount?: number;
}

export type GatewayLogSink = (level: "info" | "error", payload: string) => void;

export interface GatewayLogRuntime {
  readonly POROS_SERVICE?: string;
  readonly POROS_VERSION?: string;
  readonly GATEWAY_ENV?: string;
  readonly POROS_LOG_LEVEL?: string;
}

const GATEWAY_LOG_FIELD_KEYS = [
  "correlationId",
  "principalId",
  "provider",
  "operation",
  "status",
  "errorCode",
  "durationMs",
  "upstreamDurationMs",
  "timeoutMs",
  "timeoutStage",
  "quotaUnits",
  "upstreamRequests",
  "retryCount",
  "opportunityCount",
  "errorCount",
] as const;

function classifyGatewayLogLevel(record: GatewayLogRecord): LogSeverity {
  if (
    record.timeoutStage !== undefined ||
    record.errorCode === "PROVIDER_TIMEOUT" ||
    record.status === 504
  ) {
    return "warn";
  }
  if (
    record.status === 429 ||
    record.errorCode === "RATE_LIMIT_EXCEEDED" ||
    record.errorCode === "UPSTREAM_RATE_LIMITED"
  ) {
    return "warn";
  }
  if (record.status >= 500) return "error";
  return "info";
}

function compatibilitySinkLevel(level: LogSeverity): "info" | "error" {
  return level === "error" ? "error" : "info";
}

function assignDefined(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value !== undefined) target[key] = value;
}

function buildSafeGatewayPayload(
  record: GatewayLogRecord,
): Record<string, unknown> {
  const safePayload: Record<string, unknown> = {
    event: record.event,
    requestId: record.requestId,
    status: record.status,
    durationMs: toDurationMs(record.durationMs) ?? 0,
  };
  assignDefined(safePayload, "correlationId", record.correlationId);
  assignDefined(safePayload, "principalId", record.principalId);
  assignDefined(safePayload, "provider", record.provider);
  assignDefined(safePayload, "operation", record.operation);
  assignDefined(safePayload, "errorCode", record.errorCode);
  if (record.upstreamDurationMs !== undefined) {
    safePayload.upstreamDurationMs =
      toDurationMs(record.upstreamDurationMs) ?? 0;
  }
  assignDefined(safePayload, "timeoutMs", record.timeoutMs);
  assignDefined(safePayload, "timeoutStage", record.timeoutStage);
  assignDefined(safePayload, "quotaUnits", record.quotaUnits);
  assignDefined(safePayload, "upstreamRequests", record.upstreamRequests);
  assignDefined(safePayload, "retryCount", record.retryCount);
  assignDefined(safePayload, "opportunityCount", record.opportunityCount);
  assignDefined(safePayload, "errorCount", record.errorCount);
  return safePayload;
}

function resolveGatewayLogBindings(
  record: GatewayLogRecord,
  runtime: GatewayLogRuntime | undefined,
) {
  const identity = resolveGatewayIdentity(runtime ?? {});
  const environment = runtime?.GATEWAY_ENV === "local" ? "local" : "production";
  return {
    service: identity.service ?? "poros-gateway",
    version: identity.appVersion ?? "0.5.6",
    environment,
    requestId: record.requestId,
    ...(record.correlationId ? { correlationId: record.correlationId } : {}),
  };
}

/**
 * Emit one structured log entry containing strictly allowlisted non-sensitive
 * operational metadata. Never emits tokens, API keys, Authorization headers,
 * search queries, or raw request/response bodies.
 *
 * Injected sinks keep the historical `(level, payloadString)` contract.
 * The default console sink writes one structured object.
 */
export function emitGatewayLog(
  record: GatewayLogRecord,
  sink?: GatewayLogSink,
  runtime?: GatewayLogRuntime,
): void {
  try {
    const safePayload = buildSafeGatewayPayload(record);
    const severity = classifyGatewayLogLevel(record);
    if (sink) {
      sink(compatibilitySinkLevel(severity), JSON.stringify(safePayload));
      return;
    }
    const environment =
      runtime?.GATEWAY_ENV === "local" ? "local" : "production";
    const logger = createLogger({
      level: resolveWorkerLogLevel({
        configured: runtime?.POROS_LOG_LEVEL,
        environment,
      }),
      bindings: resolveGatewayLogBindings(record, runtime),
      allowedFieldKeys: GATEWAY_LOG_FIELD_KEYS,
    });
    const fields: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(safePayload)) {
      if (key === "event" || key === "requestId") continue;
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean"
      ) {
        fields[key] = value;
      }
    }
    logger[severity](record.event, fields as LogFields);
  } catch {
    // Logging must not change Gateway responses or hide business errors.
  }
}
