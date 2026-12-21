import { GatewayClientError } from "@workspace/gateway-client";
import { redactSecretText } from "@workspace/gateway-contracts";
import { AgentRuntimeError } from "./config.js";
import {
  isAbortError,
  isTimeoutError,
  type RequestLifecycle,
} from "./lifecycle.js";

function withFailureDetails(
  error: GatewayClientError,
  base: Record<string, unknown> = {},
): Record<string, unknown> | undefined {
  const details: Record<string, unknown> = { ...base };
  if (error.failureKind !== undefined) {
    details.failureKind = error.failureKind;
  }
  return Object.keys(details).length > 0 ? details : undefined;
}

function mapProviderTimeoutError(
  error: GatewayClientError,
  message: string,
): AgentRuntimeError {
  const base =
    error.timeoutStage !== undefined
      ? { timeoutStage: error.timeoutStage }
      : {};
  const details = withFailureDetails(error, base);
  return new AgentRuntimeError({
    code: "REQUEST_TIMEOUT",
    message: message || "Gateway provider request timed out.",
    retryable: error.retryable,
    status: 504,
    ...(details ? { details } : {}),
  });
}

function mapFallbackGatewayError(
  error: GatewayClientError,
  message: string,
): AgentRuntimeError {
  if (
    error.code === "PROVIDER_UNAVAILABLE" ||
    error.code === "UPSTREAM_UNAVAILABLE"
  ) {
    const details = withFailureDetails(error);
    return new AgentRuntimeError({
      code: "GATEWAY_UNAVAILABLE",
      message: message || "Poros Gateway is unavailable.",
      retryable: error.retryable,
      status: error.status,
      ...(details ? { details } : {}),
    });
  }
  if (error.code === "UPSTREAM_INVALID_RESPONSE") {
    const details = withFailureDetails(error);
    return new AgentRuntimeError({
      code: "EXECUTION_FAILED",
      message: message || "Upstream provider returned an invalid response.",
      retryable: false,
      status: 502,
      ...(details ? { details } : {}),
    });
  }
  return new AgentRuntimeError({
    code: "EXECUTION_FAILED",
    message: message || "Gateway execution failed.",
    retryable: error.retryable,
    status: error.status,
    details: withFailureDetails(error, { gatewayErrorCode: error.code }),
  });
}

export function mapGatewayClientError(
  error: GatewayClientError,
  secrets: readonly string[],
): AgentRuntimeError {
  const message = redactSecretText(error.message, secrets);
  if (error.code === "PROVIDER_TIMEOUT") {
    return mapProviderTimeoutError(error, message);
  }
  if (error.code === "AUTHENTICATION_FAILED") {
    return new AgentRuntimeError({
      code: "AUTHENTICATION_FAILED",
      message:
        "Gateway authentication failed. Check your Gateway Bearer token.",
      status: 401,
    });
  }
  if (error.code === "AUTHORIZATION_FAILED") {
    return new AgentRuntimeError({
      code: "AUTHORIZATION_FAILED",
      message: "Gateway principal is not authorized for this operation.",
      status: 403,
    });
  }
  if (error.code === "PROTOCOL_INCOMPATIBLE") {
    return new AgentRuntimeError({
      code: "PROTOCOL_INCOMPATIBLE",
      message:
        message ||
        "Poros client is incompatible with the Gateway contract version.",
      status: 409,
    });
  }
  if (error.code === "RATE_LIMIT_EXCEEDED") {
    return new AgentRuntimeError({
      code: "RATE_LIMIT_EXCEEDED",
      message: "Gateway rate limit exceeded. Retry after the backoff window.",
      retryable: true,
      retryAfterMs: error.retryAfterMs,
      status: 429,
    });
  }
  if (error.code === "QUOTA_EXCEEDED") {
    return new AgentRuntimeError({
      code: "QUOTA_EXCEEDED",
      message: "Gateway daily quota exceeded.",
      retryable: false,
      retryAfterMs: error.retryAfterMs,
      status: 429,
    });
  }
  if (error.code === "REQUEST_CANCELLED") {
    return new AgentRuntimeError({
      code: "REQUEST_CANCELLED",
      message: "Request was cancelled.",
      status: 408,
    });
  }
  return mapFallbackGatewayError(error, message);
}

export function mapLifecycleInterruption(
  error: unknown,
  lifecycle: RequestLifecycle,
  callerSignal: AbortSignal | undefined,
  messages: { readonly cancelled: string; readonly timeout: string },
): AgentRuntimeError | null {
  if (lifecycle.isCallerCancelled()) {
    return new AgentRuntimeError({
      code: "REQUEST_CANCELLED",
      message: messages.cancelled,
      status: 408,
    });
  }
  if (lifecycle.isTimedOut() || isTimeoutError(error, lifecycle)) {
    return new AgentRuntimeError({
      code: "REQUEST_TIMEOUT",
      message: messages.timeout,
      status: 504,
    });
  }
  if (isAbortError(error, callerSignal)) {
    return new AgentRuntimeError({
      code: "REQUEST_CANCELLED",
      message: messages.cancelled,
      status: 408,
    });
  }
  return null;
}
