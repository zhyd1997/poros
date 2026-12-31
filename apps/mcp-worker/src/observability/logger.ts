import {
  createLogger,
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
  "correlationId",
] as const;

function copySafeOptionalField(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value === undefined) return;
  if (typeof value === "string") {
    const sanitized = boundedString(value, 128);
    if (sanitized !== undefined) target[key] = sanitized;
    return;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    target[key] = value;
    return;
  }
  if (typeof value === "boolean") target[key] = value;
}

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  return trimmed;
}

export function buildSafeMcpLogEntry(
  entry: McpWorkerLogEntry,
): McpWorkerLogEntry {
  const safe: Record<string, unknown> = {
    event: boundedString(entry.event, 128) ?? "mcp.invalid_event",
    requestId: boundedString(entry.requestId, 128) ?? "unknown-request",
    status: entry.status,
    durationMs: toDurationMs(entry.durationMs) ?? 0,
  };
  for (const key of SAFE_OPTIONAL_LOG_KEYS) {
    copySafeOptionalField(safe, key, entry[key]);
  }
  return safe as unknown as McpWorkerLogEntry;
}

export function classifyMcpLogLevel(entry: McpWorkerLogEntry): LogSeverity {
  if (
    entry.failureKind === "timeout" ||
    entry.status === 504 ||
    entry.event.endsWith(".timeout")
  ) {
    return "warn";
  }
  if (
    entry.status === 429 ||
    entry.event.includes("rate_limit") ||
    entry.failureKind === "rate_limited"
  ) {
    return "warn";
  }
  if (entry.status >= 500) return "error";
  return "info";
}

function resolveMcpEnvironment(runtime: McpWorkerBindings | undefined): string {
  return runtime?.MCP_ENV === "local" ? "local" : "production";
}

/**
 * Emit one allowlisted MCP Worker log entry.
 * Injected sinks keep receiving the historical safe object.
 * The default console sink writes one structured object.
 */
export function emitMcpLog(
  entry: McpWorkerLogEntry,
  sink?: McpLogSink,
  runtime?: McpWorkerBindings,
): void {
  try {
    const safe = buildSafeMcpLogEntry(entry);
    if (sink) {
      sink(safe);
      return;
    }
    const identity = resolveMcpIdentity(runtime ?? {});
    const environment = resolveMcpEnvironment(runtime);
    const logger = createLogger({
      level: resolveWorkerLogLevel({
        configured: runtime?.POROS_LOG_LEVEL,
        environment,
      }),
      bindings: {
        service: identity.service ?? "poros-mcp",
        version: identity.appVersion ?? "0.5.6",
        environment,
        requestId: safe.requestId,
      },
      allowedFieldKeys: MCP_CONSOLE_FIELD_KEYS,
    });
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
    logger[classifyMcpLogLevel(safe)](safe.event, fields as LogFields);
  } catch {
    // Logging must not change MCP responses or hide business errors.
  }
}
