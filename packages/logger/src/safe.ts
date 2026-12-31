export const RESERVED_LOG_KEYS = [
  "level",
  "event",
  "service",
  "version",
  "environment",
  "requestId",
  "correlationId",
  "gatewayRequestId",
  "executionId",
] as const;

export type ReservedLogKey = (typeof RESERVED_LOG_KEYS)[number];

const RESERVED_KEY_SET = new Set<string>(RESERVED_LOG_KEYS);

const EVENT_PATTERN = /^[a-z][a-z0-9_.]{0,127}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const SERVICE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const VERSION_PATTERN = /^[A-Za-z0-9._+-]{1,32}$/;
const ENVIRONMENT_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

export type LogPrimitive = string | number | boolean;

export function isReservedLogKey(key: string): boolean {
  return RESERVED_KEY_SET.has(key);
}

export function sanitizeEventName(event: unknown): string {
  if (typeof event !== "string") return "log.invalid_event";
  const trimmed = event.trim();
  return EVENT_PATTERN.test(trimmed) ? trimmed : "log.invalid_event";
}

export function sanitizeToken(
  value: unknown,
  fallback: string,
  maxLength = 128,
): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return fallback;
  return TOKEN_PATTERN.test(trimmed) ? trimmed : fallback;
}

export function sanitizeService(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return fallback;
  return SERVICE_PATTERN.test(trimmed) ? trimmed : fallback;
}

export function sanitizeVersion(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) return fallback;
  return VERSION_PATTERN.test(trimmed) ? trimmed : fallback;
}

export function sanitizeEnvironment(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) return fallback;
  return ENVIRONMENT_PATTERN.test(trimmed) ? trimmed : fallback;
}

/**
 * Convert a duration to a finite, non-negative integer millisecond value.
 * Non-finite inputs are omitted by returning `undefined`.
 */
export function toDurationMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(0, Math.round(value));
}

export function isSafePrimitive(value: unknown): value is LogPrimitive {
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= 256;
  return false;
}

export function copySafeFields(
  fields: Readonly<Record<string, unknown>> | undefined,
  allowedKeys: ReadonlySet<string>,
): Record<string, LogPrimitive> {
  const safe: Record<string, LogPrimitive> = {};
  if (!fields) return safe;
  for (const key of allowedKeys) {
    if (isReservedLogKey(key)) continue;
    if (!Object.prototype.hasOwnProperty.call(fields, key)) continue;
    const value = fields[key];
    if (value === undefined) continue;
    if (!isSafePrimitive(value)) continue;
    safe[key] = value;
  }
  return safe;
}
