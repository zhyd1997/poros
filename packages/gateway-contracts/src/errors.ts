import type { SearchError } from "@workspace/core";
import { z } from "zod";

export const GATEWAY_ERROR_CODES = [
  "INVALID_REQUEST",
  "AUTHENTICATION_FAILED",
  "AUTHORIZATION_FAILED",
  "UNSUPPORTED_OPERATION",
  "RATE_LIMIT_EXCEEDED",
  "QUOTA_EXCEEDED",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_AUTH_FAILED",
  "PROVIDER_TIMEOUT",
  "UPSTREAM_FAILURE",
  "INTERNAL_ERROR",
] as const;

export const gatewayErrorCodeSchema = z.enum(GATEWAY_ERROR_CODES);
export type GatewayErrorCode = z.infer<typeof gatewayErrorCodeSchema>;

export const gatewayErrorDetailSchema = z.strictObject({
  code: gatewayErrorCodeSchema,
  message: z.string().trim().min(1).max(512),
  retryable: z.boolean(),
  retryAfterMs: z.int().nonnegative().optional(),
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
      return 400;
    case "AUTHENTICATION_FAILED":
      return 401;
    case "AUTHORIZATION_FAILED":
      return 403;
    case "UNSUPPORTED_OPERATION":
      return 400;
    case "RATE_LIMIT_EXCEEDED":
    case "QUOTA_EXCEEDED":
      return 429;
    case "PROVIDER_AUTH_FAILED":
    case "UPSTREAM_FAILURE":
      return 502;
    case "PROVIDER_UNAVAILABLE":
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
  switch (detail.code) {
    case "INVALID_REQUEST":
    case "UNSUPPORTED_OPERATION":
      code = "invalid-request";
      break;
    case "AUTHENTICATION_FAILED":
    case "AUTHORIZATION_FAILED":
    case "PROVIDER_AUTH_FAILED":
      code = "unauthorized";
      break;
    case "RATE_LIMIT_EXCEEDED":
    case "QUOTA_EXCEEDED":
      code = "rate-limited";
      break;
    case "PROVIDER_TIMEOUT":
      code = "timeout";
      break;
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_FAILURE":
    case "INTERNAL_ERROR":
      code = "unavailable";
      break;
  }

  return {
    provider,
    code,
    message: "Provider " + code,
    retryable: detail.retryable,
    ...(detail.retryAfterMs !== undefined
      ? { retryAfterMs: detail.retryAfterMs }
      : {}),
  };
}
