export const LOG_SEVERITIES = ["debug", "info", "warn", "error"] as const;
export type LogSeverity = (typeof LOG_SEVERITIES)[number];

export const LOG_LEVELS = [...LOG_SEVERITIES, "silent"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SEVERITY_SET = new Set<string>(LOG_SEVERITIES);
const LEVEL_SET = new Set<string>(LOG_LEVELS);

export function isLogSeverity(value: unknown): value is LogSeverity {
  return typeof value === "string" && SEVERITY_SET.has(value);
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && LEVEL_SET.has(value);
}

/**
 * Resolve a configured log level. Unknown or empty values fall back to `info`.
 * The raw invalid value is never returned.
 */
export function resolveLogLevel(
  raw: unknown,
  fallback: LogLevel = "info",
): LogLevel {
  if (typeof raw !== "string") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return fallback;
  return isLogLevel(normalized) ? normalized : "info";
}

/**
 * Production defaults to `info`. Local defaults to `debug`.
 * An explicit `POROS_LOG_LEVEL` wins when it is a known level.
 */
export function resolveWorkerLogLevel(params: {
  readonly configured?: unknown;
  readonly environment?: unknown;
}): LogLevel {
  if (typeof params.configured === "string" && params.configured.trim()) {
    return resolveLogLevel(params.configured, "info");
  }
  return params.environment === "local" ? "debug" : "info";
}

export function isLevelEnabled(
  configured: LogLevel,
  severity: LogSeverity,
): boolean {
  return LEVEL_RANK[severity] >= LEVEL_RANK[configured];
}

export function defaultLogLevelForEnvironment(
  environment: unknown,
): LogSeverity {
  return environment === "local" ? "debug" : "info";
}
