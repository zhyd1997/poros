import type {
  GatewayErrorCode,
  GatewayOperation,
  GatewayTimeoutStage,
} from "@workspace/gateway-contracts";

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
}

export type GatewayLogSink = (level: "info" | "error", payload: string) => void;

const defaultSink: GatewayLogSink = (level, payload) => {
  if (level === "error") {
    console.error(payload);
  } else {
    console.log(payload);
  }
};

/**
 * Emit one structured JSON log entry containing strictly allowlisted non-sensitive
 * operational metadata. Never emits tokens, API keys, Authorization headers,
 * search queries, or raw request/response bodies.
 */
export function emitGatewayLog(
  record: GatewayLogRecord,
  sink: GatewayLogSink = defaultSink,
): void {
  const safePayload: Record<string, unknown> = {
    event: record.event,
    requestId: record.requestId,
    status: record.status,
    durationMs: Math.max(0, Math.round(record.durationMs)),
  };
  if (record.correlationId !== undefined) {
    safePayload.correlationId = record.correlationId;
  }
  if (record.principalId !== undefined) {
    safePayload.principalId = record.principalId;
  }
  if (record.provider !== undefined) {
    safePayload.provider = record.provider;
  }
  if (record.operation !== undefined) {
    safePayload.operation = record.operation;
  }
  if (record.errorCode !== undefined) {
    safePayload.errorCode = record.errorCode;
  }
  if (record.upstreamDurationMs !== undefined) {
    safePayload.upstreamDurationMs = Math.max(
      0,
      Math.round(record.upstreamDurationMs),
    );
  }
  if (record.timeoutMs !== undefined) {
    safePayload.timeoutMs = record.timeoutMs;
  }
  if (record.timeoutStage !== undefined) {
    safePayload.timeoutStage = record.timeoutStage;
  }
  if (record.quotaUnits !== undefined) {
    safePayload.quotaUnits = record.quotaUnits;
  }
  if (record.upstreamRequests !== undefined) {
    safePayload.upstreamRequests = record.upstreamRequests;
  }
  if (record.retryCount !== undefined) {
    safePayload.retryCount = record.retryCount;
  }
  if (record.opportunityCount !== undefined) {
    safePayload.opportunityCount = record.opportunityCount;
  }

  sink(record.status >= 500 ? "error" : "info", JSON.stringify(safePayload));
}
