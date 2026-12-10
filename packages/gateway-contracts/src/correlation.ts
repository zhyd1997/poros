/** Trusted correlation token: UUID or opaque token capped at 128 chars. */
const CORRELATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$|^[A-Za-z0-9._-]{8,128}$/i;

/**
 * Validate untrusted inbound correlation headers before propagation/logging.
 * Returns undefined when the value is missing or unsafe.
 */
export function sanitizeCorrelationId(
  raw: string | null | undefined,
): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 128) return undefined;
  if (!CORRELATION_ID_PATTERN.test(trimmed)) return undefined;
  return trimmed;
}
