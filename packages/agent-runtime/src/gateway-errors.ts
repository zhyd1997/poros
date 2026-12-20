import { GatewayClientError } from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import { AgentRuntimeError } from "./config.js";

export function mapGatewayClientError(
  error: GatewayClientError,
  secrets: readonly string[],
): AgentRuntimeError {
  const message = redactSecretText(error.message, secrets);
  switch (error.code) {
    case "AUTHENTICATION_FAILED":
      return new AgentRuntimeError({
        code: "AUTHENTICATION_FAILED",
        message:
          "Gateway authentication failed. Check your Gateway Bearer token.",
        status: 401,
      });
    case "AUTHORIZATION_FAILED":
      return new AgentRuntimeError({
        code: "AUTHORIZATION_FAILED",
        message: "Gateway principal is not authorized for this operation.",
        status: 403,
      });
    case "PROTOCOL_INCOMPATIBLE":
      return new AgentRuntimeError({
        code: "PROTOCOL_INCOMPATIBLE",
        message:
          message ||
          "Poros client is incompatible with the Gateway contract version.",
        status: 409,
      });
    case "RATE_LIMIT_EXCEEDED":
      return new AgentRuntimeError({
        code: "RATE_LIMIT_EXCEEDED",
        message: "Gateway rate limit exceeded. Retry after the backoff window.",
        retryable: true,
        retryAfterMs: error.retryAfterMs,
        status: 429,
      });
    case "QUOTA_EXCEEDED":
      return new AgentRuntimeError({
        code: "QUOTA_EXCEEDED",
        message: "Gateway daily quota exceeded.",
        retryable: false,
        retryAfterMs: error.retryAfterMs,
        status: 429,
      });
    case "REQUEST_CANCELLED":
      return new AgentRuntimeError({
        code: "REQUEST_CANCELLED",
        message: "Request was cancelled.",
        status: 408,
      });
    case "PROVIDER_TIMEOUT": {
      const details: Record<string, unknown> = {};
      if (error.timeoutStage !== undefined) {
        details.timeoutStage = error.timeoutStage;
      }
      if (error.failureKind !== undefined) {
        details.failureKind = error.failureKind;
      }
      return new AgentRuntimeError({
        code: "REQUEST_TIMEOUT",
        message: message || "Gateway provider request timed out.",
        retryable: error.retryable,
        status: 504,
        ...(Object.keys(details).length > 0 ? { details } : {}),
      });
    }
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
      return new AgentRuntimeError({
        code: "GATEWAY_UNAVAILABLE",
        message: message || "Poros Gateway is unavailable.",
        retryable: error.retryable,
        status: error.status,
        ...(error.failureKind !== undefined
          ? { details: { failureKind: error.failureKind } }
          : {}),
      });
    case "UPSTREAM_INVALID_RESPONSE":
      return new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: message || "Upstream provider returned an invalid response.",
        retryable: false,
        status: 502,
        ...(error.failureKind !== undefined
          ? { details: { failureKind: error.failureKind } }
          : {}),
      });
    default: {
      const details: Record<string, unknown> = {
        gatewayErrorCode: error.code,
      };
      if (error.failureKind !== undefined) {
        details.failureKind = error.failureKind;
      }
      return new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: message || "Gateway execution failed.",
        retryable: error.retryable,
        status: error.status,
        details,
      });
    }
  }
}
