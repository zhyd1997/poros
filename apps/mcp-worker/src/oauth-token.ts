import type { Context } from "hono";
import { coordinator } from "./oauth-provider.js";
import { emitMcpLog } from "./middleware/security.js";
import { isFormUrlEncoded } from "./oauth-ui.js";
import type {
  McpWorkerAppEnv,
  McpWorkerRouteLabel,
  McpWorkerRuntimeDeps,
} from "./types.js";

export async function handleTokenRequest(params: {
  readonly c: Context<McpWorkerAppEnv>;
  readonly deps: McpWorkerRuntimeDeps;
  readonly req: Request;
  readonly routeLabel: McpWorkerRouteLabel;
  readonly elapsedMs: () => number;
}): Promise<{ readonly early: boolean; readonly response: Response }> {
  const { c, deps, req, routeLabel, elapsedMs } = params;
  if (
    req.method !== "POST" ||
    !isFormUrlEncoded(req.headers.get("content-type"))
  ) {
    emitMcpLog(
      {
        event: "mcp.oauth.error",
        requestId: c.get("requestId"),
        transport: c.get("config").gatewayTransport,
        method: c.req.method,
        route: routeLabel,
        status: 400,
        durationMs: elapsedMs(),
        errorCode: "invalid_request",
        oauthCategory: "token-endpoint-request",
        oauthReason:
          req.method !== "POST" ? "method_not_allowed" : "invalid_content_type",
      },
      deps.logSink,
    );
    return { early: true, response: c.json({ error: "invalid_request" }, 400) };
  }
  const exchanged = await coordinator(c.env).exchangeWithTelemetry(req);
  emitMcpLog(
    {
      event: exchanged.telemetry.event,
      requestId: c.get("requestId"),
      transport: c.get("config").gatewayTransport,
      method: c.req.method,
      route: routeLabel,
      status: exchanged.telemetry.status,
      refreshTokenIssued: exchanged.telemetry.refreshTokenIssued,
      accessTokenExpiresIn: exchanged.telemetry.accessTokenExpiresIn,
      offlineAccessGranted: exchanged.telemetry.offlineAccessGranted,
      durationMs: elapsedMs(),
      ...(exchanged.telemetry.errorCode !== undefined
        ? { errorCode: exchanged.telemetry.errorCode }
        : {}),
      ...(exchanged.telemetry.grantType !== undefined
        ? { oauthGrantType: exchanged.telemetry.grantType }
        : {}),
      ...(exchanged.telemetry.oauthCategory !== undefined
        ? { oauthCategory: exchanged.telemetry.oauthCategory }
        : {}),
      ...(exchanged.telemetry.oauthReason !== undefined
        ? { oauthReason: exchanged.telemetry.oauthReason }
        : {}),
    },
    deps.logSink,
  );
  return { early: false, response: exchanged.response };
}

export function finalizeOAuthResponse(
  result: Response,
  requestId: string,
): Response {
  const headers = new Headers(result.headers);
  headers.delete("access-control-allow-origin");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-request-id", requestId);
  return new Response(result.body, { status: result.status, headers });
}
