import {
  createLogger,
  resolveWorkerLogLevel,
  type LogFields,
  type LogSeverity,
  type Logger,
} from "@workspace/logger";
import type {
  SearchCompletionEvent,
  SearchProviderDiagnostic,
} from "@workspace/mcp-server";
import { resolveMcpIdentity } from "../identity.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../types.js";

const SEARCH_FIELD_KEYS = [
  "executionId",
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
  "gatewayRequestId",
  "transport",
  "provider",
  "providerStatus",
  "stopReason",
  "latencyMs",
  "timeoutMs",
  "attempts",
  "requests",
  "retries",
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

const ABNORMAL_STOP_REASONS = new Set([
  "timeout",
  "deadline",
  "error",
  "cancelled",
]);

export interface SearchLogContext {
  readonly requestId: string;
  readonly gatewayRequestId?: string;
  readonly executionId?: string;
  readonly transport?: "http" | "service-binding";
  readonly runtime?: McpWorkerBindings;
  readonly logSink?: (entry: McpWorkerLogEntry) => void;
  readonly searchLogSink?: (entry: Readonly<Record<string, unknown>>) => void;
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
      service: identity.service ?? "poros-mcp",
      version: identity.appVersion ?? "0.5.6",
      environment,
      requestId: context.requestId,
      ...(context.gatewayRequestId
        ? { gatewayRequestId: context.gatewayRequestId }
        : {}),
      ...(context.executionId ? { executionId: context.executionId } : {}),
    },
    allowedFieldKeys: SEARCH_FIELD_KEYS,
    sink: context.searchLogSink
      ? (record) => {
          context.searchLogSink?.(record);
        }
      : context.logSink
        ? (record) => {
            context.logSink?.(record as unknown as McpWorkerLogEntry);
          }
        : undefined,
  });
}

function isAbnormalProvider(provider: SearchProviderDiagnostic): boolean {
  if (provider.providerStatus === "failed") return true;
  if (ABNORMAL_STOP_REASONS.has(provider.stopReason)) return true;
  return false;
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
  const optionalKeys = [
    "executionId",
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
  ] as const;
  for (const key of optionalKeys) {
    const value = event[key];
    if (value !== undefined) fields[key] = value;
  }
  return fields;
}

function providerLevel(provider: SearchProviderDiagnostic): LogSeverity {
  return isAbnormalProvider(provider) ? "warn" : "debug";
}

export function emitSearchDiagnostics(
  event: SearchCompletionEvent,
  context: SearchLogContext,
): void {
  try {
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
      const level = providerLevel(provider);
      if (!logger.enabled(level)) continue;
      logger[level]("search.provider.completed", {
        provider: provider.provider,
        providerStatus: provider.providerStatus,
        stopReason: provider.stopReason,
        latencyMs: provider.latencyMs,
        ...(provider.timeoutMs !== undefined
          ? { timeoutMs: provider.timeoutMs }
          : {}),
        attempts: provider.attempts,
        retrieved: provider.retrieved,
        valid: provider.valid,
        ...(provider.requests !== undefined
          ? { requests: provider.requests }
          : {}),
        ...(provider.retries !== undefined
          ? { retries: provider.retries }
          : {}),
        ...(event.executionId ? { executionId: event.executionId } : {}),
        durationMs: provider.latencyMs,
      });
    }
  } catch {
    // Search diagnostics must not change tool results.
  }
}
