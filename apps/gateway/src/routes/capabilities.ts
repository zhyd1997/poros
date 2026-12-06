import {
  GATEWAY_API_VERSION,
  GATEWAY_LIMITS,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { Hono } from "hono";
import { jsonGatewayError } from "../http-error.js";
import { checkEdgeRateLimit } from "../middleware/rate-limit.js";
import { emitGatewayLog } from "../observability/logger.js";
import {
  listGatewayProviders,
  toPublicCapability,
} from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export function createCapabilitiesRoute(deps: GatewayRuntimeDeps) {
  const route = new Hono<GatewayAppEnv>();

  route.get("/", async (c) => {
    const principal = c.get("principal");
    if (!principal) {
      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        event: "gateway.capabilities.unauthenticated",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const rateDecision = await checkEdgeRateLimit(
      c.env.RL_PRINCIPAL_STANDARD,
      `principal:${principal.id}:capabilities`,
      60_000,
    );
    if (!rateDecision.allowed) {
      return jsonGatewayError(c, {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Rate limit exceeded.",
        retryable: true,
        retryAfterMs: rateDecision.retryAfterMs,
        event: "gateway.capabilities.rate_limited",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const runtimeConfig = c.get("runtimeConfig");
    const providers = listGatewayProviders(runtimeConfig)
      .filter((entry) => principal.allowedProviders.includes(entry.id))
      .map((entry) =>
        toPublicCapability(entry, runtimeConfig, principal.allowedOperations),
      );

    const payload: CapabilitiesResponse = {
      apiVersion: GATEWAY_API_VERSION,
      principalId: principal.id,
      providers,
      limits: {
        maxRequestBodyBytes: GATEWAY_LIMITS.maxRequestBodyBytes,
        maxResponseBodyBytes: GATEWAY_LIMITS.maxResponseBodyBytes,
        maxPageSize: GATEWAY_LIMITS.maxPageSize,
        maxTimeoutMs: runtimeConfig.maxTimeoutMs,
      },
    };

    const nowMs = (deps.now?.() ?? new Date()).getTime();
    emitGatewayLog(
      {
        event: "gateway.capabilities",
        requestId: c.get("requestId"),
        principalId: principal.id,
        status: 200,
        durationMs: Math.max(0, nowMs - c.get("startedAtMs")),
      },
      deps.logSink,
    );

    return c.json(payload, 200);
  });

  return route;
}
