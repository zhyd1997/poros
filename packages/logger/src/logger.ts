import {
  isLevelEnabled,
  resolveLogLevel,
  type LogLevel,
  type LogSeverity,
} from "./levels.js";
import {
  copySafeFields,
  isReservedLogKey,
  sanitizeEnvironment,
  sanitizeEventName,
  sanitizeService,
  sanitizeToken,
  sanitizeVersion,
  toDurationMs,
  type LogPrimitive,
} from "./safe.js";

export interface LoggerBindings {
  readonly service: string;
  readonly version: string;
  readonly environment: string;
  readonly requestId: string;
  readonly correlationId?: string;
  readonly gatewayRequestId?: string;
  readonly executionId?: string;
}

export type LogFieldValue = LogPrimitive;
export type LogFields = Readonly<Record<string, LogFieldValue | undefined>>;
export type LogFieldsInput = LogFields | (() => LogFields);

export interface StructuredLogRecord extends LoggerBindings {
  readonly level: LogSeverity;
  readonly event: string;
  readonly durationMs?: number;
  readonly [key: string]: LogPrimitive | undefined;
}

export type LogSink = (record: StructuredLogRecord) => void;

export interface CreateLoggerOptions {
  readonly level?: unknown;
  readonly sink?: LogSink;
  readonly silent?: boolean;
  readonly bindings: LoggerBindings;
  readonly allowedFieldKeys?: readonly string[];
}

export interface Logger {
  readonly level: LogLevel;
  readonly bindings: LoggerBindings;
  enabled(severity: LogSeverity): boolean;
  child(bindings: Partial<LoggerBindings>): Logger;
  debug(event: string, fields?: LogFieldsInput): void;
  info(event: string, fields?: LogFieldsInput): void;
  warn(event: string, fields?: LogFieldsInput): void;
  error(event: string, fields?: LogFieldsInput): void;
}

const DEFAULT_ALLOWED_FIELD_KEYS = [
  "correlationId",
  "gatewayRequestId",
  "executionId",
  "durationMs",
  "principalId",
  "provider",
  "operation",
  "status",
  "errorCode",
  "upstreamDurationMs",
  "timeoutMs",
  "timeoutStage",
  "quotaUnits",
  "upstreamRequests",
  "retryCount",
  "opportunityCount",
  "errorCount",
  "transport",
  "failureKind",
  "upstreamStatus",
  "method",
  "route",
  "requiredScope",
  "missingScope",
  "refreshTokenIssued",
  "accessTokenExpiresIn",
  "offlineAccessGranted",
  "oauthGrantType",
  "oauthCategory",
  "oauthReason",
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
  "resultLimited",
  "responseLimited",
  "resultOmittedCount",
  "responseOmittedCount",
  "providerStatus",
  "stopReason",
  "latencyMs",
  "attempts",
  "requests",
  "retries",
] as const;

function defaultConsoleSink(record: StructuredLogRecord): void {
  switch (record.level) {
    case "debug":
      console.debug(record);
      return;
    case "warn":
      console.warn(record);
      return;
    case "error":
      console.error(record);
      return;
    default:
      console.info(record);
  }
}

function sanitizeOptionalToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const sanitized = sanitizeToken(value, "");
  return sanitized || undefined;
}

function optionalBinding(
  key: "correlationId" | "gatewayRequestId" | "executionId",
  value: unknown,
): Partial<LoggerBindings> {
  const sanitized = sanitizeOptionalToken(value);
  return sanitized ? { [key]: sanitized } : {};
}

function freezeBindings(bindings: LoggerBindings): LoggerBindings {
  return Object.freeze({
    service: sanitizeService(bindings.service, "unknown-service"),
    version: sanitizeVersion(bindings.version, "unknown"),
    environment: sanitizeEnvironment(bindings.environment, "production"),
    requestId: sanitizeToken(bindings.requestId, "unknown-request"),
    ...optionalBinding("correlationId", bindings.correlationId),
    ...optionalBinding("gatewayRequestId", bindings.gatewayRequestId),
    ...optionalBinding("executionId", bindings.executionId),
  });
}

function resolveFields(fields: LogFieldsInput | undefined): LogFields {
  if (!fields) return {};
  if (typeof fields === "function") return fields();
  return fields;
}

class StructuredLogger implements Logger {
  readonly level: LogLevel;
  readonly bindings: LoggerBindings;
  readonly #sink: LogSink;
  readonly #allowedFieldKeys: ReadonlySet<string>;

  constructor(options: {
    readonly level: LogLevel;
    readonly sink: LogSink;
    readonly bindings: LoggerBindings;
    readonly allowedFieldKeys: ReadonlySet<string>;
  }) {
    this.level = options.level;
    this.bindings = options.bindings;
    this.#sink = options.sink;
    this.#allowedFieldKeys = options.allowedFieldKeys;
  }

  enabled(severity: LogSeverity): boolean {
    return isLevelEnabled(this.level, severity);
  }

  child(bindings: Partial<LoggerBindings>): Logger {
    return new StructuredLogger({
      level: this.level,
      sink: this.#sink,
      bindings: freezeBindings({
        ...this.bindings,
        ...bindings,
        service: bindings.service ?? this.bindings.service,
        version: bindings.version ?? this.bindings.version,
        environment: bindings.environment ?? this.bindings.environment,
        requestId: bindings.requestId ?? this.bindings.requestId,
      }),
      allowedFieldKeys: this.#allowedFieldKeys,
    });
  }

  debug(event: string, fields?: LogFieldsInput): void {
    this.#emit("debug", event, fields);
  }

  info(event: string, fields?: LogFieldsInput): void {
    this.#emit("info", event, fields);
  }

  warn(event: string, fields?: LogFieldsInput): void {
    this.#emit("warn", event, fields);
  }

  error(event: string, fields?: LogFieldsInput): void {
    this.#emit("error", event, fields);
  }

  #emit(severity: LogSeverity, event: string, fields?: LogFieldsInput): void {
    if (!this.enabled(severity)) return;
    try {
      const resolved = resolveFields(fields);
      const safeFields = copySafeFields(resolved, this.#allowedFieldKeys);
      const durationMs = toDurationMs(resolved.durationMs);
      const record: Record<string, LogPrimitive> = {
        level: severity,
        event: sanitizeEventName(event),
        service: this.bindings.service,
        version: this.bindings.version,
        environment: this.bindings.environment,
        requestId: this.bindings.requestId,
      };
      if (this.bindings.correlationId) {
        record.correlationId = this.bindings.correlationId;
      }
      if (this.bindings.gatewayRequestId) {
        record.gatewayRequestId = this.bindings.gatewayRequestId;
      }
      if (this.bindings.executionId) {
        record.executionId = this.bindings.executionId;
      }
      if (durationMs !== undefined) {
        record.durationMs = durationMs;
      }
      for (const [key, value] of Object.entries(safeFields)) {
        if (isReservedLogKey(key) || key === "durationMs") continue;
        record[key] = value;
      }
      this.#sink(Object.freeze(record) as StructuredLogRecord);
    } catch {
      // Logging must never change business results or throw into callers.
    }
  }
}

export function createLogger(options: CreateLoggerOptions): Logger {
  const silent = options.silent === true;
  const level = silent ? "silent" : resolveLogLevel(options.level, "info");
  const sink = options.sink ?? defaultConsoleSink;
  const allowedFieldKeys = new Set(
    options.allowedFieldKeys ?? DEFAULT_ALLOWED_FIELD_KEYS,
  );
  return new StructuredLogger({
    level,
    sink: (record) => {
      try {
        sink(record);
      } catch {
        // Sink failures are isolated from request handling.
      }
    },
    bindings: freezeBindings(options.bindings),
    allowedFieldKeys,
  });
}

export { defaultConsoleSink };
