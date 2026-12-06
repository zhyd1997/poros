import { Hono } from "hono";
import { jsonGatewayError } from "./http-error.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import {
  createPreAuthRateLimitMiddleware,
  enforceUnauthenticatedRateLimit,
} from "./middleware/rate-limit.js";
import { createRequestContextMiddleware } from "./middleware/request-context.js";
import { createCapabilitiesRoute } from "./routes/capabilities.js";
import { createExecuteRoute } from "./routes/execute.js";
import { createHealthRoute } from "./routes/health.js";
import { createOpenApiRoute } from "./routes/openapi.js";
import type { GatewayAppEnv, GatewayRuntimeDeps } from "./types.js";

/**
 * Create the Hono Gateway application with explicit dependency injection so the
 * exact same routing, auth, rate-limiting, quota, and dispatch pipeline runs in
 * Cloudflare Workers production and deterministic tests.
 */
export function createGatewayApp(deps: GatewayRuntimeDeps = {}) {
  const app = new Hono<GatewayAppEnv>();

  app.use("*", createRequestContextMiddleware(deps));
  app.use("*", createPreAuthRateLimitMiddleware(deps));

  // Public liveness (exempt from API abuse counters) and OpenAPI contract routes.
  app.route("/health", createHealthRoute());
  app.route("/v1/openapi.json", createOpenApiRoute());

  // Authenticated v1 API surface.
  const auth = createAuthMiddleware(deps);
  app.use("/v1/capabilities", auth);
  app.use("/v1/providers/*", auth);

  app.route("/v1/capabilities", createCapabilitiesRoute(deps));
  app.route("/v1/providers", createExecuteRoute(deps));

  app.notFound(async (c) => {
    if (!c.get("principal")) {
      const limited = await enforceUnauthenticatedRateLimit(
        c,
        deps,
        "gateway.rate_limit.unknown_route",
      );
      if (limited) return limited;
    }
    return jsonGatewayError(c, {
      code: "INVALID_REQUEST",
      message: "Route not found.",
      source: "gateway",
      usage: { upstreamDispatched: false, requests: 0 },
      statusOverride: 404,
      event: "gateway.not_found",
      logSink: deps.logSink,
      now: deps.now,
    });
  });

  app.onError((_error, c) =>
    jsonGatewayError(c, {
      code: "INTERNAL_ERROR",
      message: "Internal gateway error.",
      source: "gateway",
      usage: { upstreamDispatched: false, requests: 0 },
      statusOverride: 500,
      event: "gateway.unhandled_error",
      logSink: deps.logSink,
      now: deps.now,
    }),
  );

  return app;
}
