import type { SearchError } from "@workspace/core";
import { z } from "zod";
import { gatewayProviderIdSchema } from "./schemas.js";

export const GATEWAY_ERROR_CODES = [
  "INVALID_REQUEST",
  "AUTHENTICATION_FAILED",
  "AUTHORIZATION_FAILED",
  "UNSUPPORTED_OPERATION",
  "PROTOCOL_INCOMPATIBLE",
  "RATE_LIMIT_EXCEEDED",
  "QUOTA_EXCEEDED",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_AUTH_FAILED",
  "PROVIDER_TIMEOUT",
  "UPSTREAM_RATE_LIMITED",
  "UPSTREAM_CREDIT_EXHAUSTED",
  "UPSTREAM_INVALID_RESPONSE",
  "UPSTREAM_UNAVAILABLE",
  "UPSTREAM_INVALID_REQUEST",
  "REQUEST_CANCELLED",
  "UPSTREAM_FAILURE",
  "INTERNAL_ERROR",
] as const;

export const gatewayErrorCodeSchema = z.enum(GATEWAY_ERROR_CODES);
export type GatewayErrorCode = z.infer<typeof gatewayErrorCodeSchema>;

export const gatewayErrorSourceSchema = z.enum([
  "gateway",
  "upstream",
  "client",
]);
export type GatewayErrorSource = z.infer<typeof gatewayErrorSourceSchema>;

export const gatewayErrorUsageSchema = z.strictObject({
  upstreamDispatched: z.boolean(),
  requests: z.int().nonnegative().optional(),
  retries: z.int().nonnegative().optional(),
  uncertain: z.boolean().optional(),
});
export type GatewayErrorUsage = z.infer<typeof gatewayErrorUsageSchema>;

export const gatewayTimeoutStageSchema = z.enum([
  "gateway_connect",
  "gateway_response_body",
  "upstream_provider",
  "lifecycle_deadline",
]);
export type GatewayTimeoutStage = z.infer<typeof gatewayTimeoutStageSchema>;

export const gatewayErrorDetailSchema = z.strictObject({
  code: gatewayErrorCodeSchema,
  message: z.string().trim().min(1).max(512),
  retryable: z.boolean(),
  retryAfterMs: z.int().nonnegative().optional(),
  source: gatewayErrorSourceSchema.optional(),
  provider: gatewayProviderIdSchema.optional(),
  scope: z.string().trim().min(1).max(64).optional(),
  timeoutStage: gatewayTimeoutStageSchema.optional(),
  usage: gatewayErrorUsageSchema.optional(),
});
export type GatewayErrorDetail = z.infer<typeof gatewayErrorDetailSchema>;

export const gatewayErrorEnvelopeSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(128),
  error: gatewayErrorDetailSchema,
});
export type GatewayErrorEnvelope = z.infer<typeof gatewayErrorEnvelopeSchema>;

export function gatewayErrorHttpStatus(code: GatewayErrorCode): number {
  switch (code) {
    case "INVALID_REQUEST":
    case "UNSUPPORTED_OPERATION":
      return 400;
    case "AUTHENTICATION_FAILED":
      return 401;
    case "AUTHORIZATION_FAILED":
      return 403;
    case "PROTOCOL_INCOMPATIBLE":
      return 409;
    case "REQUEST_CANCELLED":
      return 408;
    case "RATE_LIMIT_EXCEEDED":
    case "QUOTA_EXCEEDED":
      return 429;
    case "PROVIDER_AUTH_FAILED":
    case "UPSTREAM_RATE_LIMITED":
    case "UPSTREAM_CREDIT_EXHAUSTED":
    case "UPSTREAM_INVALID_RESPONSE":
    case "UPSTREAM_INVALID_REQUEST":
    case "UPSTREAM_FAILURE":
      return 502;
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
      return 503;
    case "PROVIDER_TIMEOUT":
      return 504;
    case "INTERNAL_ERROR":
      return 500;
  }
}

export function mapGatewayErrorToSearchError(
  provider: string,
  detail: GatewayErrorDetail,
): SearchError {
  let code: SearchError["code"];
  let retryable = detail.retryable;

  switch (detail.code) {
    case "INVALID_REQUEST":
    case "UNSUPPORTED_OPERATION":
    case "UPSTREAM_INVALID_REQUEST":
    case "PROTOCOL_INCOMPATIBLE":
      code = "invalid-request";
      retryable = false;
      break;
    case "AUTHENTICATION_FAILED":
    case "AUTHORIZATION_FAILED":
    case "PROVIDER_AUTH_FAILED":
      code = "unauthorized";
      retryable = false;
      break;
    case "QUOTA_EXCEEDED":
    case "UPSTREAM_CREDIT_EXHAUSTED":
      code = "rate-limited";
      retryable = false;
      break;
    case "RATE_LIMIT_EXCEEDED":
    case "UPSTREAM_RATE_LIMITED":
      code = "rate-limited";
      break;
    case "PROVIDER_TIMEOUT":
      code = "timeout";
      break;
    case "REQUEST_CANCELLED":
      code = "cancelled";
      retryable = false;
      break;
    case "UPSTREAM_INVALID_RESPONSE":
      code = "invalid-response";
      retryable = false;
      break;
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
    case "UPSTREAM_FAILURE":
    case "INTERNAL_ERROR":
      code = "unavailable";
      break;
  }

  return {
    provider: detail.provider ?? provider,
    ...(detail.scope !== undefined ? { scope: detail.scope } : {}),
    code,
    message: "Provider " + code,
    retryable,
    ...(detail.retryAfterMs !== undefined
      ? { retryAfterMs: detail.retryAfterMs }
      : {}),
  };
}
