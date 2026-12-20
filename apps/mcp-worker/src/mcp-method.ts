import { createRequestLifecycle } from "@workspace/agent-runtime";
import type { Context } from "hono";
import type { McpRequestAuthenticator } from "./auth.js";
import {
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
} from "./middleware/security.js";
import {
  createPerRequestTransportResolver,
  runBoundedAuth,
} from "./mcp-lifecycle.js";
import type { McpPrincipal, McpWorkerAppEnv } from "./types.js";
import type { CreateMcpWorkerAppOptions } from "./mcp-app-options.js";

export async function handleMcpUnsupportedMethod(
  c: Context<McpWorkerAppEnv>,
  options: CreateMcpWorkerAppOptions,
  methodAuthenticator: McpRequestAuthenticator<McpPrincipal>,
): Promise<Response> {
  const config = c.get("config");
  const deadlineMs = options.requestDeadlineMs ?? config.requestDeadlineMs;
  const lifecycle = createRequestLifecycle({
    signal: c.req.raw.signal,
    deadlineMs,
    now: () => (options.now?.() ?? new Date()).getTime(),
  });
  const resolveTransport = createPerRequestTransportResolver(c, options);

  try {
    const authResult = await runBoundedAuth(
      methodAuthenticator,
      c.req.raw,
      c,
      lifecycle,
      options,
      {
        env: c.env,
        resolveTransport,
        correlationId: c.get("requestId"),
      },
    );
    if (!authResult.ok) {
      if (authResult.status === 401) {
        const limited = await enforceUnauthenticatedRateLimit(c, options);
        if (limited) return limited;
      }
      return jsonMcpError(c, {
        status: authResult.status,
        code: authResult.code,
        message: authResult.message,
        retryAfterMs: authResult.retryAfterMs,
        wwwAuthenticate: authResult.wwwAuthenticate,
        event: authResult.reasonEvent,
        gatewayRequestId: authResult.gatewayRequestId,
        transport: config.gatewayTransport,
        failureKind: authResult.failureKind,
        upstreamStatus: authResult.upstreamStatus,
        requiredScope: authResult.requiredScope,
        missingScope: authResult.missingScope,
        oauthCategory: authResult.oauthCategory,
        oauthReason: authResult.oauthReason,
        deps: options,
      });
    }
    c.set("caller", authResult.caller);
    return jsonMcpError(c, {
      status: 405,
      code: "METHOD_NOT_ALLOWED",
      message:
        "Stateless Streamable HTTP MCP endpoint accepts POST requests only.",
      allow: "POST",
      event: "mcp.method_not_allowed",
      gatewayRequestId: authResult.gatewayRequestId,
      transport: config.gatewayTransport,
      deps: options,
    });
  } finally {
    lifecycle.dispose();
  }
}
