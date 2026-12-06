import type { GatewayOperation } from "@workspace/gateway-contracts";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import type { AuthenticatedPrincipal } from "../auth/principals.js";
import { jsonGatewayError } from "../http-error.js";
import type {
  GatewayAppEnv,
  GatewayRuntimeDeps,
  RateLimiterBinding,
} from "../types.js";

export const RATE_LIMIT_PERIOD_MS = 60_000;

export type EdgeRateLimitDecision =
  | { readonly outcome: "allowed" }
  | { readonly outcome: "rate-limited"; readonly retryAfterMs: number }
  | { readonly outcome: "binding-missing" }
  | { readonly outcome: "binding-unavailable" };

const TRUSTED_IP_PATTERN = /^[0-9a-fA-F:.]{2,64}$/;
const UNKNOWN_CALLER_BUCKET = "unknown-caller";

/**
 * Derive a stable caller identity strictly from trusted Cloudflare edge metadata
 * (`cf-connecting-ip`). Never trusts client-spoofable forwarding headers
 * (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`, `True-Client-IP`) and never
 * incorporates request paths, query strings, tokens, or random IDs.
 *
 * When Cloudflare caller metadata is absent (e.g. local dev or unit tests),
 * falls back to a single bounded shared bucket (`unknown-caller`).
 */
export function extractTrustedCallerKey(request: Request): string {
  const cfConnectingIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfConnectingIp && TRUSTED_IP_PATTERN.test(cfConnectingIp)) {
    return `ip:${cfConnectingIp.toLowerCase()}`;
  }
  return UNKNOWN_CALLER_BUCKET;
}

/**
 * Evaluate a Cloudflare Workers Rate Limiting binding with explicit fail-closed
 * semantics:
 * - Missing binding -> `binding-missing` (500 INTERNAL_ERROR) so misconfiguration
 *   never silently disables security-critical abuse protections.
 * - Throwing binding -> `binding-unavailable` (503 PROVIDER_UNAVAILABLE, retryable)
 *   so edge limiter failures fail closed rather than silently bypassing limits.
 */
export async function checkEdgeRateLimit(
  limiter: RateLimiterBinding | undefined,
  key: string,
  periodMs: number = RATE_LIMIT_PERIOD_MS,
): Promise<EdgeRateLimitDecision> {
  if (!limiter || typeof limiter.limit !== "function") {
    return { outcome: "binding-missing" };
  }
  try {
    const outcome = await limiter.limit({ key });
    if (!outcome.success) {
      return { outcome: "rate-limited", retryAfterMs: periodMs };
    }
    return { outcome: "allowed" };
  } catch {
    return { outcome: "binding-unavailable" };
  }
}

export function selectPrincipalRateLimiter(
  env: GatewayAppEnv["Bindings"],
  tier: AuthenticatedPrincipal["rateLimitTier"],
): RateLimiterBinding | undefined {
  return tier === "restricted"
    ? env.RL_PRINCIPAL_RESTRICTED
    : env.RL_PRINCIPAL_STANDARD;
}

export function renderRateLimitFailure(
  c: Context<GatewayAppEnv>,
  decision: Exclude<EdgeRateLimitDecision, { outcome: "allowed" }>,
  options: {
    readonly limitMessage: string;
    readonly rateLimitedEvent: string;
    readonly provider?: string;
    readonly operation?: GatewayOperation;
    readonly deps: GatewayRuntimeDeps;
  },
): Response {
  if (decision.outcome === "rate-limited") {
    return jsonGatewayError(c, {
      code: "RATE_LIMIT_EXCEEDED",
      message: options.limitMessage,
      retryable: true,
      retryAfterMs: decision.retryAfterMs,
      source: "gateway",
      usage: { upstreamDispatched: false, requests: 0 },
      provider: options.provider,
      operation: options.operation,
      event: options.rateLimitedEvent,
      logSink: options.deps.logSink,
      now: options.deps.now,
    });
  }
  if (decision.outcome === "binding-missing") {
    return jsonGatewayError(c, {
      code: "INTERNAL_ERROR",
      message: "Gateway rate-limit protection is not configured.",
      retryable: false,
      source: "gateway",
      usage: { upstreamDispatched: false, requests: 0 },
      provider: options.provider,
      operation: options.operation,
      event: "gateway.rate_limit.misconfigured",
      logSink: options.deps.logSink,
      now: options.deps.now,
    });
  }
  return jsonGatewayError(c, {
    code: "PROVIDER_UNAVAILABLE",
    message: "Gateway rate-limit protection is temporarily unavailable.",
    retryable: true,
    source: "gateway",
    usage: { upstreamDispatched: false, requests: 0 },
    provider: options.provider,
    operation: options.operation,
    event: "gateway.rate_limit.unavailable",
    logSink: options.deps.logSink,
    now: options.deps.now,
  });
}

/**
 * Enforce the authenticated principal's configured rate-limit tier (`standard`
 * or `restricted`) consistently across authenticated Gateway endpoints.
 */
export async function enforcePrincipalTierRateLimit(
  c: Context<GatewayAppEnv>,
  principal: AuthenticatedPrincipal,
  deps: GatewayRuntimeDeps,
  context: {
    readonly event: string;
    readonly provider?: string;
    readonly operation?: GatewayOperation;
  },
): Promise<Response | null> {
  const limiter = selectPrincipalRateLimiter(c.env, principal.rateLimitTier);
  const decision = await checkEdgeRateLimit(
    limiter,
    `principal:${principal.id}`,
    RATE_LIMIT_PERIOD_MS,
  );
  if (decision.outcome === "allowed") return null;
  return renderRateLimitFailure(c, decision, {
    limitMessage: "Principal rate limit exceeded.",
    rateLimitedEvent: context.event,
    provider: context.provider,
    operation: context.operation,
    deps,
  });
}

/**
 * Enforce additional burst protection for expensive upstream providers and LLM
 * expansion operations, keyed by stable `(principalId, providerId)`.
 */
export async function enforceExpensiveOperationRateLimit(
  c: Context<GatewayAppEnv>,
  principal: AuthenticatedPrincipal,
  providerId: string,
  operation: GatewayOperation,
  deps: GatewayRuntimeDeps,
): Promise<Response | null> {
  const decision = await checkEdgeRateLimit(
    c.env.RL_PRINCIPAL_EXPENSIVE,
    `principal:${principal.id}:${providerId}`,
    RATE_LIMIT_PERIOD_MS,
  );
  if (decision.outcome === "allowed") return null;
  return renderRateLimitFailure(c, decision, {
    limitMessage: "Provider burst rate limit exceeded.",
    rateLimitedEvent: "gateway.execute.rate_limited_expensive",
    provider: providerId,
    operation,
    deps,
  });
}

/**
 * Enforce tight unauthenticated abuse protection (missing/malformed credentials,
 * failed authentication attempts, or unauthenticated probing of unknown routes).
 * Keyed strictly by trusted caller identity — never pathname, query, or token.
 */
export async function enforceUnauthenticatedRateLimit(
  c: Context<GatewayAppEnv>,
  deps: GatewayRuntimeDeps,
  event = "gateway.rate_limit.unauthenticated",
): Promise<Response | null> {
  const callerKey = extractTrustedCallerKey(c.req.raw);
  const decision = await checkEdgeRateLimit(
    c.env.RL_UNAUTHENTICATED,
    `unauth:${callerKey}`,
    RATE_LIMIT_PERIOD_MS,
  );
  if (decision.outcome === "allowed") return null;
  return renderRateLimitFailure(c, decision, {
    limitMessage: "Too many unauthenticated requests.",
    rateLimitedEvent: event,
    deps,
  });
}

/**
 * Coarse pre-authentication ingress rate-limit middleware applied before
 * cryptographic token verification and body reading on non-health routes.
 * Uses a high enough ceiling (`RL_PREAUTH`) that ordinary authenticated
 * workloads are not unintentionally throttled while bounding brute-force/flood
 * traffic before expensive auth work.
 */
export function createPreAuthRateLimitMiddleware(deps: GatewayRuntimeDeps) {
  return createMiddleware<GatewayAppEnv>(async (c, next) => {
    // Keep public liveness probe lightweight and exempt from API abuse counters.
    if (c.req.method === "GET" && c.req.path === "/health") {
      await next();
      return;
    }

    const callerKey = extractTrustedCallerKey(c.req.raw);
    const decision = await checkEdgeRateLimit(
      c.env.RL_PREAUTH,
      `preauth:${callerKey}`,
      RATE_LIMIT_PERIOD_MS,
    );
    if (decision.outcome !== "allowed") {
      return renderRateLimitFailure(c, decision, {
        limitMessage: "Too many requests.",
        rateLimitedEvent: "gateway.rate_limit.preauth",
        deps,
      });
    }

    await next();
  });
}
