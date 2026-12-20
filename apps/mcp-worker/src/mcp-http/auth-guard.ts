import {
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import type { Context } from "hono";
import type {
  McpAuthResult,
  McpAuthTransportContext,
  McpRequestAuthenticator,
} from "../auth.js";
import {
  enforceUnauthenticatedRateLimit,
  jsonMcpError,
} from "../middleware/security.js";
import { challenge } from "../oauth.js";
import { resourceChallengeScope, searchScope } from "../oauth-scopes.js";
import type {
  AuthenticatedMcpCaller,
  McpPrincipal,
  McpWorkerAppEnv,
  McpWorkerRuntimeDeps,
} from "../types.js";

export function lifecycleAbortResponse(
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  stage: string,
  deps: McpWorkerRuntimeDeps,
): Response {
  const cancelled = lifecycle.isCallerCancelled();
  return jsonMcpError(c, {
    status: cancelled ? 408 : 504,
    code: cancelled ? "REQUEST_CANCELLED" : "REQUEST_TIMEOUT",
    message: cancelled
      ? "Request was cancelled by caller."
      : "MCP request exceeded configured lifecycle deadline.",
    event: `mcp.${stage}.${cancelled ? "cancelled" : "timeout"}`,
    failureKind: cancelled ? "cancelled" : "timeout",
    deps,
  });
}

export async function runBoundedAuth<Caller extends McpPrincipal>(
  authenticator: McpRequestAuthenticator<Caller>,
  c: Context<McpWorkerAppEnv>,
  lifecycle: RequestLifecycle,
  deps: McpWorkerRuntimeDeps,
  transportContext: McpAuthTransportContext,
): Promise<McpAuthResult<Caller>> {
  try {
    return await raceWithSignal(
      authenticator.authenticate(
        c.req.raw,
        c.get("config"),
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

export async function renderAuthFailure(
  c: Context<McpWorkerAppEnv>,
  authResult: Extract<McpAuthResult<McpPrincipal>, { ok: false }>,
  deps: McpWorkerRuntimeDeps,
): Promise<Response> {
  if (authResult.status === 401) {
    const limited = await enforceUnauthenticatedRateLimit(c, deps);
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
    transport: c.get("config").gatewayTransport,
    failureKind: authResult.failureKind,
    upstreamStatus: authResult.upstreamStatus,
    requiredScope: authResult.requiredScope,
    missingScope: authResult.missingScope,
    oauthCategory: authResult.oauthCategory,
    oauthReason: authResult.oauthReason,
    deps,
  });
}

export function checkSearchScopeStepUp(
  c: Context<McpWorkerAppEnv>,
  caller: AuthenticatedMcpCaller,
  bodyBytes: Uint8Array,
  deps: McpWorkerRuntimeDeps,
): Response | null {
  if (!caller.scopes || caller.scopes.includes(searchScope)) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(bodyBytes));
  } catch {
    return null;
  }
  const messages = Array.isArray(payload) ? payload : [payload];
  const invokesSearch = messages.some(
    (m) =>
      typeof m === "object" &&
      m !== null &&
      (m as { method?: unknown; params?: { name?: unknown } }).method ===
        "tools/call" &&
      (m as { params?: { name?: unknown } }).params?.name === "poros_search",
  );
  if (!invokesSearch) return null;
  return jsonMcpError(c, {
    status: 403,
    code: "AUTHORIZATION_FAILED",
    message: "Search permission required.",
    event: "mcp.oauth.insufficient_scope",
    requiredScope: resourceChallengeScope,
    missingScope: searchScope,
    wwwAuthenticate: challenge(
      c.env,
      resourceChallengeScope,
      "insufficient_scope",
    ),
    deps,
  });
}

export function mapStreamConsumptionFailure(
  c: Context<McpWorkerAppEnv>,
  reason: "aborted" | "too-large" | "secret-detected" | "stream-error",
  lifecycle: RequestLifecycle,
  deps: McpWorkerRuntimeDeps,
): Response {
  if (reason === "aborted") {
    return lifecycleAbortResponse(c, lifecycle, "response", deps);
  }
  if (reason === "too-large") {
    return jsonMcpError(c, {
      status: 500,
      code: "RESPONSE_TOO_LARGE",
      message: "MCP response exceeded configured byte ceiling.",
      event: "mcp.response.oversized",
      deps,
    });
  }
  if (reason === "secret-detected") {
    return jsonMcpError(c, {
      status: 500,
      code: "INTERNAL_ERROR",
      message: "Response blocked by secret redaction safeguard.",
      event: "mcp.response.secret_blocked",
      deps,
    });
  }
  return jsonMcpError(c, {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "Failed to read MCP response stream.",
    event: "mcp.response.stream_error",
    deps,
  });
}
