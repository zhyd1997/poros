import {
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import type { Context } from "hono";
import type {
  McpAuthResult,
  McpAuthTransportContext,
  McpRequestAuthenticator,
} from "./auth.js";
import { jsonMcpError } from "./middleware/security.js";
import { resolveGatewayTransport } from "./transport.js";
import type {
  McpPrincipal,
  McpWorkerAppEnv,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "./types.js";

export function lifecycleAbortResponse(
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  stage: string,
  deps: McpWorkerRuntimeDeps,
): Response {
  if (lifecycle.isCallerCancelled()) {
    return jsonMcpError(c, {
      status: 408,
      code: "REQUEST_CANCELLED",
      message: "Request was cancelled by caller.",
      event: `mcp.${stage}.cancelled`,
      failureKind: "cancelled",
      deps,
    });
  }
  return jsonMcpError(c, {
    status: 504,
    code: "REQUEST_TIMEOUT",
    message: "MCP request exceeded configured lifecycle deadline.",
    event: `mcp.${stage}.timeout`,
    failureKind: "timeout",
    deps,
  });
}

export function createPerRequestTransportResolver(
  c: Context<McpWorkerAppEnv>,
  deps: McpWorkerRuntimeDeps,
): () => ResolvedGatewayTransport {
  let cached: ResolvedGatewayTransport | undefined;
  return () => {
    if (!cached) {
      cached = resolveGatewayTransport(c.env, c.get("config"), deps);
    }
    return cached;
  };
}

export async function runBoundedAuth<Caller extends McpPrincipal>(
  authenticator: McpRequestAuthenticator<Caller>,
  request: Request,
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  deps: McpWorkerRuntimeDeps,
  transportContext: McpAuthTransportContext,
): Promise<McpAuthResult<Caller>> {
  const config = c.get("config");
  try {
    return await raceWithSignal(
      authenticator.authenticate(
        request,
        config,
        deps,
        lifecycle,
        transportContext,
      ),
      lifecycle.signal,
    );
  } catch {
    if (lifecycle.isCallerCancelled()) {
      return {
        ok: false,
        status: 408,
        code: "REQUEST_CANCELLED",
        message: "Request was cancelled during authentication.",
        reasonEvent: "mcp.auth.cancelled",
        failureKind: "cancelled",
      };
    }
    if (lifecycle.isTimedOut()) {
      return {
        ok: false,
        status: 504,
        code: "REQUEST_TIMEOUT",
        message: "Request exceeded deadline during authentication.",
        reasonEvent: "mcp.auth.timeout",
        failureKind: "timeout",
      };
    }
    return {
      ok: false,
      status: 503,
      code: "GATEWAY_UNAVAILABLE",
      message: "Unable to verify credentials with Poros Gateway.",
      reasonEvent: "mcp.auth.gateway_unavailable",
      failureKind: "transport_error",
    };
  }
}
