import { AuthorizationError } from "@cloudflare/workers-oauth-provider";
import type { Context } from "hono";
import { emitMcpLog } from "./middleware/security.js";
import { callbackNavigation, htmlErrorResponse } from "./oauth-ui.js";
import type {
  McpWorkerAppEnv,
  McpWorkerRouteLabel,
  McpWorkerRuntimeDeps,
} from "./types.js";
import { prefersHtml } from "./ui/error.js";

export async function respondOAuthCatch(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly deps: McpWorkerRuntimeDeps;
  readonly error: unknown;
  readonly req: Request;
  readonly url: URL;
  readonly routeLabel: McpWorkerRouteLabel;
  readonly elapsedMs: () => number;
}): Promise<Response> {
  const { c, deps, error, req, url, routeLabel, elapsedMs } = params;
  if (error instanceof AuthorizationError) {
    emitMcpLog(
      {
        event: "mcp.oauth.error",
        requestId: c.get("requestId"),
        transport: c.get("config").gatewayTransport,
        method: c.req.method,
        route: routeLabel,
        status: error.redirectTo ? 303 : 400,
        durationMs: elapsedMs(),
        errorCode: error.code,
        oauthCategory: "authorization-request",
      },
      deps.logSink,
    );
    if (req.method === "POST" && error.redirectTo && error.redirectUri)
      return callbackNavigation(
        error.redirectTo,
        error.redirectUri,
        new Headers({ "cache-control": "no-store" }),
        c.get("requestId"),
      );
    // GET failures are ordinary navigations. form-action does not apply.
    if (error.redirectTo)
      return new Response(null, {
        status: 303,
        headers: {
          location: error.redirectTo,
          "referrer-policy": "no-referrer",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-request-id": c.get("requestId"),
        },
      });
    if (url.pathname === "/authorize" && prefersHtml(req))
      return htmlErrorResponse("invalid_request", 400, c.get("requestId"));
    return c.json({ error: "invalid_request" }, 400);
  }
  emitMcpLog(
    {
      event: "mcp.oauth.unavailable",
      requestId: c.get("requestId"),
      transport: c.get("config").gatewayTransport,
      method: c.req.method,
      route: routeLabel,
      status: 503,
      durationMs: elapsedMs(),
      errorCode: "temporarily_unavailable",
      failureKind: "oauth_storage_unavailable",
      oauthCategory: "oauth-infrastructure",
      oauthReason: "storage_or_state_error",
    },
    deps.logSink,
  );
  if (url.pathname === "/authorize" && prefersHtml(req))
    return htmlErrorResponse(
      "temporarily_unavailable",
      503,
      c.get("requestId"),
    );
  return c.json({ error: "temporarily_unavailable" }, 503);
}
