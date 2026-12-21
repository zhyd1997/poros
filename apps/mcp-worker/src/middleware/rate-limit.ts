import type { RateLimiterBinding } from "../types.js";

const RATE_LIMIT_PERIOD_MS = 60_000;
const TRUSTED_IP_PATTERN = /^[0-9a-fA-F:.]{2,64}$/;
const UNKNOWN_CALLER_BUCKET = "unknown-caller";

export function extractTrustedCallerKey(request: Request): string {
  const cfConnectingIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp && TRUSTED_IP_PATTERN.test(cfConnectingIp)) {
    return `ip:${cfConnectingIp.toLowerCase()}`;
  }
  return UNKNOWN_CALLER_BUCKET;
}

export type EdgeRateLimitDecision =
  | { readonly outcome: "allowed" }
  | { readonly outcome: "rate-limited"; readonly retryAfterMs: number }
  | { readonly outcome: "binding-missing" }
  | { readonly outcome: "binding-unavailable" };

export async function checkEdgeRateLimit(
  limiter: RateLimiterBinding | undefined,
  key: string,
  periodMs: number = RATE_LIMIT_PERIOD_MS,
): Promise<EdgeRateLimitDecision> {
  if (!limiter || typeof limiter.limit !== "function") {
    return { outcome: "binding-missing" };
  }
  try {
    const result = await limiter.limit({ key });
    if (!result.success) {
      return { outcome: "rate-limited", retryAfterMs: periodMs };
    }
    return { outcome: "allowed" };
  } catch {
    return { outcome: "binding-unavailable" };
  }
}
