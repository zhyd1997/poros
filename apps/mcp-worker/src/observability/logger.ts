import {
  createLogger,
  isolateSideEffect,
  resolveWorkerLogLevel,
  toDurationMs,
  type LogFields,
  type LogSeverity,
} from "@workspace/logger";
import { resolveMcpIdentity } from "../identity.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../types.js";

export type McpLogSink = (entry: McpWorkerLogEntry) => void;

const SAFE_OPTIONAL_LOG_KEYS = [
  "gatewayRequestId",
  "transport",
  "failureKind",
  "upstreamStatus",
  "method",
  "route",
  "principalId",
  "errorCode",
  "requiredScope",
  "missingScope",
  "refreshTokenIssued",
  "accessTokenExpiresIn",
  "offlineAccessGranted",
  "oauthGrantType",
  "oauthCategory",
  "oauthReason",
] as const;

const MCP_CONSOLE_FIELD_KEYS = [
  ...SAFE_OPTIONAL_LOG_KEYS,
  "status",
  "durationMs",
] as const;

const RATE_LIMIT_EVENTS = new Set([
  "mcp.rate_limit.principal",
  "mcp.rate_limit.unauthenticated",
  "mcp.rate_limit.preauth",
  "mcp.rate_limit.unknown_route",
  "mcp.oauth.rate_limited",
  "mcp.auth.gateway_rate_limited",
]);

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

function assignOptionalLogField(
  target: Partial<McpWorkerLogEntry>,
  key: (typeof SAFE_OPTIONAL_LOG_KEYS)[number],
  value: unknown,
): void {
  if (typeof value === "string") {
    const sanitized = boundedString(value, 128);
    if (sanitized !== undefined) {
      (target as Record<string, unknown>)[key] = sanitized;
    }
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    (target as Record<string, unknown>)[key] = value;
    return;
  }
  if (typeof value === "boolean") {
    (target as Record<string, unknown>)[key] = value;
  }
}

export function buildSafeMcpLogEntry(
  entry: McpWorkerLogEntry,
): McpWorkerLogEntry {
  const safe: McpWorkerLogEntry = {
    event: boundedString(entry.event, 128) ?? "mcp.invalid_event",
    requestId: boundedString(entry.requestId, 128) ?? "unknown-request",
    status: entry.status,
    durationMs: toDurationMs(entry.durationMs) ?? 0,
  };
  for (const key of SAFE_OPTIONAL_LOG_KEYS) {
    assignOptionalLogField(safe, key, entry[key]);
  }
  return safe;
}

function isTimeoutEntry(entry: McpWorkerLogEntry): boolean {
  return (
    entry.failureKind === "timeout" ||
    entry.status === 504 ||
    entry.event.endsWith(".timeout")
  );
}

function isRateLimitEntry(entry: McpWorkerLogEntry): boolean {
  return (
    entry.status === 429 ||
    entry.failureKind === "rate_limited" ||
    RATE_LIMIT_EVENTS.has(entry.event)
  );
}

export function classifyMcpLogLevel(entry: McpWorkerLogEntry): LogSeverity {
  if (isTimeoutEntry(entry)) return "warn";
  if (entry.status >= 500) return "error";
  if (isRateLimitEntry(entry)) return "warn";
  return "info";
}

function resolveMcpEnvironment(runtime: McpWorkerBindings | undefined): string {
  return runtime?.MCP_ENV === "local" ? "local" : "production";
}

function mcpConsoleFields(
  safe: McpWorkerLogEntry,
): Record<string, string | number | boolean> {
  const fields: Record<string, string | number | boolean> = {
    status: safe.status,
    durationMs: safe.durationMs,
  };
  for (const key of SAFE_OPTIONAL_LOG_KEYS) {
    const value = safe[key];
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

/**
 * Emit one allowlisted MCP Worker log entry.
 * Injected sinks keep receiving the historical safe object and honor the
 * configured log level. The default console sink writes one structured object.
 */
export function emitMcpLog(
  entry: McpWorkerLogEntry,
  sink?: McpLogSink,
  runtime?: McpWorkerBindings,
): void {
  isolateSideEffect(() => {
    const safe = buildSafeMcpLogEntry(entry);
    const identity = resolveMcpIdentity(runtime ?? {});
    const environment = resolveMcpEnvironment(runtime);
    const logger = createLogger({
      level: resolveWorkerLogLevel({
        configured: runtime?.POROS_LOG_LEVEL,
        environment,
      }),
      bindings: {
        service: identity.service ?? "",
        version: identity.appVersion ?? "",
        environment,
        requestId: safe.requestId,
      },
      allowedFieldKeys: MCP_CONSOLE_FIELD_KEYS,
      sink: sink
        ? () => {
            return sink(safe);
          }
        : undefined,
    });
    logger[classifyMcpLogLevel(safe)](
      safe.event,
      mcpConsoleFields(safe) as LogFields,
    );
  });
}
