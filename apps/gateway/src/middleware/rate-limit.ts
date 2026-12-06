import type { RateLimiterBinding } from "../types.js";

export interface EdgeRateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterMs?: number;
}

/**
 * Check a Cloudflare Workers Rate Limiting binding for location-local edge burst
 * protection. This is intentionally separate from authoritative global quotas.
 */
export async function checkEdgeRateLimit(
  limiter: RateLimiterBinding | undefined,
  key: string,
  periodMs: number,
): Promise<EdgeRateLimitDecision> {
  if (!limiter || typeof limiter.limit !== "function") {
    return { allowed: true };
  }
  try {
    const outcome = await limiter.limit({ key });
    if (!outcome.success) {
      return { allowed: false, retryAfterMs: periodMs };
    }
    return { allowed: true };
  } catch {
    // Edge rate limiter is best-effort burst protection; authoritative quota DO fails closed.
    return { allowed: true };
  }
}
