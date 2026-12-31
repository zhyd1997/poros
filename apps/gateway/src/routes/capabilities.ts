import {
  GATEWAY_API_VERSION,
  GATEWAY_LIMITS,
  capabilitiesResponseSchema,
  type CapabilitiesResponse,
  type GatewayProviderCapability,
} from "@workspace/gateway-contracts";
import { Hono } from "hono";
import { jsonGatewayError } from "../http-error.js";
import { resolveGatewayIdentity } from "../identity.js";
import { enforcePrincipalTierRateLimit } from "../middleware/rate-limit.js";
import { emitGatewayLog } from "../observability/logger.js";
import {
  listGatewayProviders,
  toPublicCapability,
} from "../providers/registry.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "../types.js";

export function createCapabilitiesRoute(deps: GatewayRuntimeDeps) {
  const route = new Hono<GatewayAppEnv>();

  route.get("/", async function handleCapabilitiesGet(c) {
    const principal = c.get("principal");
    if (!principal) {
      return jsonGatewayError(c, {
        code: "AUTHENTICATION_FAILED",
        message: "Authentication failed.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.capabilities.unauthenticated",
        logSink: deps.logSink,
        now: deps.now,
      });
    }

    const rateLimited = await enforcePrincipalTierRateLimit(
      c,
      principal,
      deps,
      {
        event: "gateway.capabilities.rate_limited",
      },
    );
    if (rateLimited) return rateLimited;

    const runtimeConfig = c.get("runtimeConfig");
    const providers = listGatewayProviders(runtimeConfig)
      .filter((entry) => principal.allowedProviders.includes(entry.id))
      .map((entry) =>
        toPublicCapability(entry, runtimeConfig, principal.allowedOperations),
      )
      .filter((cap): cap is GatewayProviderCapability => cap !== null);

    const providerMaxTimeoutMs: Record<string, number> = {};
    if (runtimeConfig.providerTimeouts) {
      for (const cap of providers) {
        if (
          cap.operations.includes("search") &&
          Object.hasOwn(runtimeConfig.providerTimeouts, cap.id)
        ) {
          providerMaxTimeoutMs[cap.id] =
            runtimeConfig.providerTimeouts[cap.id]!;
        }
      }
    }

    const identity = resolveGatewayIdentity(c.env);
    const payload: CapabilitiesResponse = {
      apiVersion: GATEWAY_API_VERSION,
      principalId: principal.id,
      ...(c.req.header("poros-capability-features") === "profiles"
        ? { allowedProfiles: [...(principal.allowedProfiles ?? [])] }
        : {}),
      providers,
      limits: {
        maxRequestBodyBytes: GATEWAY_LIMITS.maxRequestBodyBytes,
        maxResponseBodyBytes: GATEWAY_LIMITS.maxResponseBodyBytes,
        maxPageSize: GATEWAY_LIMITS.maxPageSize,
        maxTimeoutMs: runtimeConfig.maxTimeoutMs,
        ...(Object.keys(providerMaxTimeoutMs).length > 0
          ? { providerMaxTimeoutMs }
          : {}),
      },
      ...(identity.contractVersion
        ? { contractVersion: identity.contractVersion }
        : {}),
      ...(identity.appVersion ? { appVersion: identity.appVersion } : {}),
      ...(identity.gitSha ? { gitSha: identity.gitSha } : {}),
      ...(identity.buildId ? { buildId: identity.buildId } : {}),
      ...(identity.service ? { service: identity.service } : {}),
    };

    const validated = capabilitiesResponseSchema.safeParse(payload);
    if (!validated.success) {
      return jsonGatewayError(c, {
        code: "INTERNAL_ERROR",
        message: "Gateway capabilities response failed schema validation.",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
        event: "gateway.capabilities.invalid_response",
        logSink: deps.logSink,
        now: deps.now,
      });
    }
    const nowMs = (deps.now?.() ?? new Date()).getTime();
    emitGatewayLog(
      {
        event: "gateway.capabilities",
        requestId: c.get("requestId"),
        ...(c.get("correlationId")
          ? { correlationId: c.get("correlationId") }
          : {}),
        principalId: principal.id,
        status: 200,
        durationMs: Math.max(0, nowMs - c.get("startedAtMs")),
      },
      deps.logSink,
      c.env,
    );

    return c.json(validated.data, 200);
  });

  return route;
}
