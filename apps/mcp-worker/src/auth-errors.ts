import {
  isAbortError,
  isTimeoutError,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import { GatewayClientError } from "@workspace/gateway-client";
import type { McpAuthResult } from "./auth.js";

export function cancelledAuthResult(
  observedGatewayRequestId?: string,
): Extract<McpAuthResult, { ok: false }> {
  return {
    ok: false,
    status: 408,
    code: "REQUEST_CANCELLED",
    message: "Request was cancelled during authentication.",
    reasonEvent: "mcp.auth.cancelled",
    failureKind: "cancelled",
    ...(observedGatewayRequestId !== undefined
      ? { gatewayRequestId: observedGatewayRequestId }
      : {}),
  };
}

export function timeoutAuthResult(
  observedGatewayRequestId?: string,
): Extract<McpAuthResult, { ok: false }> {
  return {
    ok: false,
    status: 504,
    code: "REQUEST_TIMEOUT",
    message: "Request exceeded deadline during authentication.",
    reasonEvent: "mcp.auth.timeout",
    failureKind: "timeout",
    ...(observedGatewayRequestId !== undefined
      ? { gatewayRequestId: observedGatewayRequestId }
      : {}),
  };
}

export function mapBearerAuthFailure(params: {
  readonly error: unknown;
  readonly request: Request;
  readonly lifecycle?: RequestLifecycle;
  readonly signal: AbortSignal;
  readonly observedGatewayRequestId?: string;
}): Extract<McpAuthResult, { ok: false }> {
  const { error, request, lifecycle, signal, observedGatewayRequestId } =
    params;
  if (lifecycle?.isCallerCancelled() || request.signal.aborted) {
    return cancelledAuthResult(observedGatewayRequestId);
  }
  if (lifecycle?.isTimedOut() || isTimeoutError(error, lifecycle)) {
    return timeoutAuthResult(observedGatewayRequestId);
  }
  if (isAbortError(error, signal)) {
    return cancelledAuthResult(observedGatewayRequestId);
  }
  if (error instanceof GatewayClientError) {
    return mapGatewayClientAuthError(error, observedGatewayRequestId);
  }
  return {
    ok: false,
    status: 503,
    code: "GATEWAY_UNAVAILABLE",
    message: "Unable to verify credentials with Poros Gateway.",
    reasonEvent: "mcp.auth.gateway_unavailable",
    failureKind: "transport_error",
    ...(observedGatewayRequestId !== undefined
      ? { gatewayRequestId: observedGatewayRequestId }
      : {}),
  };
}

function mapGatewayClientAuthError(
  error: GatewayClientError,
  observedGatewayRequestId?: string,
): Extract<McpAuthResult, { ok: false }> {
  const gatewayRequestId = error.requestId ?? observedGatewayRequestId;
  const diag = {
    ...(gatewayRequestId !== undefined ? { gatewayRequestId } : {}),
    ...(error.upstreamStatus !== undefined
      ? { upstreamStatus: error.upstreamStatus }
      : {}),
  };

  if (
    error.code === "AUTHENTICATION_FAILED" &&
    error.failureKind !== "cloudflare_infra_error"
  ) {
    return {
      ok: false,
      status: 401,
      code: "AUTHENTICATION_FAILED",
      message: "Invalid, expired, or revoked Gateway Bearer token.",
      wwwAuthenticate: 'Bearer realm="poros-mcp", error="invalid_token"',
      reasonEvent: "mcp.auth.rejected",
      failureKind: "auth_rejected",
      ...diag,
    };
  }
  if (
    error.code === "AUTHORIZATION_FAILED" &&
    error.failureKind !== "cloudflare_infra_error"
  ) {
    return {
      ok: false,
      status: 403,
      code: "AUTHORIZATION_FAILED",
      message: "Gateway principal is not authorized for this operation.",
      reasonEvent: "mcp.auth.forbidden",
      failureKind: "authorization_rejected",
      ...diag,
    };
  }
  if (
    error.code === "PROTOCOL_INCOMPATIBLE" &&
    error.failureKind !== "cloudflare_infra_error"
  ) {
    return {
      ok: false,
      status: 409,
      code: "PROTOCOL_INCOMPATIBLE",
      message:
        error.message ||
        "Poros MCP Worker is incompatible with the Gateway contract version.",
      reasonEvent: "mcp.auth.protocol_incompatible",
      failureKind: "protocol_incompatible",
      ...diag,
    };
  }
  if (
    error.code === "QUOTA_EXCEEDED" &&
    error.failureKind !== "cloudflare_infra_error"
  ) {
    return {
      ok: false,
      status: 429,
      code: "QUOTA_EXCEEDED",
      message: "Gateway daily quota exceeded.",
      retryAfterMs: error.retryAfterMs,
      reasonEvent: "mcp.auth.gateway_quota_exceeded",
      failureKind: "quota_exhausted",
      ...diag,
    };
  }
  if (
    error.code === "RATE_LIMIT_EXCEEDED" &&
    error.failureKind !== "cloudflare_infra_error"
  ) {
    return {
      ok: false,
      status: 429,
      code: "RATE_LIMIT_EXCEEDED",
      message: "Gateway rate limit exceeded.",
      retryAfterMs: error.retryAfterMs,
      reasonEvent: "mcp.auth.gateway_rate_limited",
      failureKind: "rate_limited",
      ...diag,
    };
  }
  if (error.code === "PROVIDER_TIMEOUT") {
    return {
      ok: false,
      status: 504,
      code: "REQUEST_TIMEOUT",
      message: "Timed out verifying credentials with Poros Gateway.",
      reasonEvent: "mcp.auth.gateway_timeout",
      failureKind: error.failureKind ?? "timeout",
      ...diag,
    };
  }
  return {
    ok: false,
    status: 503,
    code: "GATEWAY_UNAVAILABLE",
    message: "Unable to verify credentials with Poros Gateway.",
    reasonEvent: "mcp.auth.gateway_unavailable",
    failureKind: error.failureKind ?? "gateway_http_error",
    ...diag,
  };
}
