import { createMiddleware } from "hono/factory";
import {
  extractBearerToken,
  parsePrincipalsConfig,
  validatePrincipalsConfig,
  verifyBearerToken,
} from "../auth/principals.js";
import { jsonGatewayError } from "../http-error.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";
import { enforceUnauthenticatedRateLimit } from "./rate-limit.js";

export function createAuthMiddleware(deps: GatewayRuntimeDeps) {
  return createMiddleware<GatewayAppEnv>(async (c, next) => {
    // Step 1: Reject missing, oversized, or syntactically malformed credentials
    // BEFORE loading principal policy or running SHA-256 / constant-time scans.
    const authHeader = c.req.header("authorization");
    const extracted = extractBearerToken(authHeader);
    if ("error" in extracted) {
      const limited = await enforceUnauthenticatedRateLimit(
        c,
        deps,
        "gateway.rate_limit.unauthenticated",
      );
      if (limited) return limited;

      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        retryable: false,
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event:
          extracted.error === "missing-header"
            ? "gateway.auth.missing"
            : "gateway.auth.malformed",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 2: Load and validate server-managed principal policy.
    let principalsConfig;
    try {
      principalsConfig =
        deps.principalsConfig !== undefined
          ? validatePrincipalsConfig(deps.principalsConfig)
          : parsePrincipalsConfig(c.env.GATEWAY_PRINCIPALS_JSON);
    } catch {
      return jsonGatewayError(c, {
        code: "INTERNAL_ERROR",
        message: "Gateway authentication policy is unavailable.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.auth.misconfigured",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    // Step 3: Constant-time SHA-256 digest verification across all principals.
    const now = deps.now?.() ?? new Date();
    const result = await verifyBearerToken(authHeader, principalsConfig, now);

    if (!result.ok) {
      const limited = await enforceUnauthenticatedRateLimit(
        c,
        deps,
        "gateway.rate_limit.unauthenticated",
      );
      if (limited) return limited;

      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        retryable: false,
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.auth.failed",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    c.set("rawToken", extracted.token);
    c.set("principal", result.principal);
    await next();
  });
}
