import {
  createLogger,
  isolateSideEffect,
  resolveWorkerLogLevel,
  type LogFields,
  type LogSeverity,
  type Logger,
} from "@workspace/logger";
import {
  isAbnormalProvider,
  type SearchCompletionEvent,
  type SearchProviderDiagnostic,
} from "@workspace/mcp-server";
import { resolveMcpIdentity } from "../identity.js";
import type { McpWorkerBindings } from "../types.js";

export type SearchLogSink = (
  entry: Readonly<Record<string, unknown>>,
) => void;

const SEARCH_FIELD_KEYS = [
  "durationMs",
  "profile",
  "selectionMode",
  "searchStatus",
  "providerCount",
  "completedProviders",
  "partialProviders",
  "failedProviders",
  "skippedProviders",
  "retrieved",
  "valid",
  "unique",
  "filteredOut",
  "returned",
  "upstreamRequests",
  "retryCount",
  "errorCount",
  "errorCode",
  "resultLimited",
  "responseLimited",
  "resultOmittedCount",
  "responseOmittedCount",
  "transport",
  "provider",
  "providerStatus",
  "stopReason",
  "latencyMs",
  "timeoutMs",
  "attempts",
  "requests",
  "retries",
  "errorCodes",
] as const;

const EXPECTED_ERROR_CODES = new Set([
  "INVALID_INPUT",
  "AUTHENTICATION_FAILED",
  "AUTHORIZATION_FAILED",
  "REQUEST_CANCELLED",
  "LIMIT_EXCEEDED",
]);

const WARN_ERROR_CODES = new Set([
  "RATE_LIMIT_EXCEEDED",
  "QUOTA_EXCEEDED",
  "REQUEST_TIMEOUT",
  "GATEWAY_UNAVAILABLE",
  "RESPONSE_TOO_LARGE",
]);

export interface SearchLogContext {
  readonly requestId: string;
  readonly gatewayRequestId?: string;
  readonly executionId?: string;
  readonly transport?: "http" | "service-binding";
  readonly runtime?: McpWorkerBindings;
  readonly searchLogSink?: SearchLogSink;
}

function environmentOf(runtime: McpWorkerBindings | undefined): string {
  return runtime?.MCP_ENV === "local" ? "local" : "production";
}

function createSearchLogger(context: SearchLogContext): Logger {
  const identity = resolveMcpIdentity(context.runtime ?? {});
  const environment = environmentOf(context.runtime);
  return createLogger({
    level: resolveWorkerLogLevel({
      configured: context.runtime?.POROS_LOG_LEVEL,
      environment,
    }),
    bindings: {
      service: identity.service ?? "",
      version: identity.appVersion ?? "",
      environment,
      requestId: context.requestId,
      ...(context.gatewayRequestId
        ? { gatewayRequestId: context.gatewayRequestId }
        : {}),
      ...(context.executionId ? { executionId: context.executionId } : {}),
    },
    allowedFieldKeys: SEARCH_FIELD_KEYS,
    sink: context.searchLogSink
      ? (record) => context.searchLogSink?.(record)
      : undefined,
  });
}

function classifySearchLevel(event: SearchCompletionEvent): LogSeverity {
  if (event.outcome === "failed" && event.errorCode) {
    if (EXPECTED_ERROR_CODES.has(event.errorCode)) return "info";
    if (WARN_ERROR_CODES.has(event.errorCode)) return "warn";
    return "error";
  }
  if (event.searchStatus === "failed") return "error";
  if (event.searchStatus === "partial") {
    const abnormal = event.providers?.some(isAbnormalProvider) ?? false;
    return abnormal ? "warn" : "info";
  }
  return "info";
}

function summaryFields(event: SearchCompletionEvent): LogFields {
  const fields: Record<string, string | number | boolean> = {
    durationMs: event.durationMs,
  };
  for (const key of SEARCH_FIELD_KEYS) {
    if (key === "durationMs" || key === "transport") continue;
    const value = event[key as keyof SearchCompletionEvent];
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      fields[key] = value;
    }
  }
  return fields;
}

function providerFields(
  provider: SearchProviderDiagnostic,
  event: SearchCompletionEvent,
): LogFields {
  return {
    provider: provider.provider,
    providerStatus: provider.providerStatus,
    stopReason: provider.stopReason,
    latencyMs: provider.latencyMs,
    attempts: provider.attempts,
    retrieved: provider.retrieved,
    valid: provider.valid,
    durationMs: provider.latencyMs,
    ...(provider.timeoutMs !== undefined
      ? { timeoutMs: provider.timeoutMs }
      : {}),
    ...(provider.requests !== undefined ? { requests: provider.requests } : {}),
    ...(provider.retries !== undefined ? { retries: provider.retries } : {}),
    ...(provider.errorCodes && provider.errorCodes.length > 0
      ? { errorCodes: provider.errorCodes.join(",") }
      : {}),
    ...(event.executionId ? { executionId: event.executionId } : {}),
  };
}

export function emitSearchDiagnostics(
  event: SearchCompletionEvent,
  context: SearchLogContext,
): void {
  isolateSideEffect(() => {
    const logger = createSearchLogger({
      ...context,
      executionId: event.executionId,
    });
    const terminalEvent =
      event.outcome === "failed" || event.searchStatus === "failed"
        ? "search.failed"
        : "search.completed";
    logger[classifySearchLevel(event)](terminalEvent, summaryFields(event));
    if (!event.providers) return;
    for (const provider of event.providers) {
      const level = isAbnormalProvider(provider) ? "warn" : "debug";
      if (!logger.enabled(level)) continue;
      logger[level](
        "search.provider.completed",
        providerFields(provider, event),
      );
    }
  });
}
