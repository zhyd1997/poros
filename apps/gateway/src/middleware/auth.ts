import { createMiddleware } from "hono/factory";
import {
  extractBearerToken,
  parsePrincipalsConfig,
  verifyBearerToken,
} from "../auth/principals.js";
import { jsonGatewayError } from "../http-error.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import { checkEdgeRateLimit } from "./rate-limit.js";

function unauthenticatedRateLimitKey(request: Request): string {
  const path = new URL(request.url).pathname;
  const cfRay = request.headers.get("cf-connecting-ip");
  return cfRay ? `unauth:${path}:${cfRay}` : `unauth:${path}`;
}

export function createAuthMiddleware(deps: GatewayRuntimeDeps) {
  return createMiddleware<GatewayAppEnv>(async (c, next) => {
    let principalsConfig;
    try {
      principalsConfig =
        deps.principalsConfig ??
        parsePrincipalsConfig(c.env.GATEWAY_PRINCIPALS_JSON);
    } catch {
      return jsonGatewayError(c, {
        code: "INTERNAL_ERROR",
        message: "Gateway authentication policy is unavailable.",
        event: "gateway.auth.misconfigured",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const authHeader = c.req.header("authorization");
    const now = deps.now?.() ?? new Date();
    const result = await verifyBearerToken(authHeader, principalsConfig, now);

    if (!result.ok) {
      const rateLimit = await checkEdgeRateLimit(
        c.env.RL_UNAUTHENTICATED,
        unauthenticatedRateLimitKey(c.req.raw),
        60_000,
      );
      if (!rateLimit.allowed) {
        return jsonGatewayError(c, {
          code: "RATE_LIMIT_EXCEEDED",
          message: "Too many unauthenticated requests.",
          retryable: true,
          retryAfterMs: rateLimit.retryAfterMs,
          event: "gateway.rate_limit.unauthenticated",
          logSink: deps.logSink,
          now: deps.now,
        });
      }

      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        retryable: false,
        event: "gateway.auth.failed",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const extracted = extractBearerToken(authHeader);
    if ("token" in extracted) {
      c.set("rawToken", extracted.token);
    }
    c.set("principal", result.principal);
    await next();
  });
}
