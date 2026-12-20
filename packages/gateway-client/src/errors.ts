import type {
  GatewayErrorCode,
  GatewayErrorDetail,
  GatewayErrorSource,
  GatewayErrorUsage,
  GatewayTimeoutStage,
} from "@workspace/gateway-contracts";

export type GatewayClientFailureKind =
  | "transport_error"
  | "gateway_http_error"
  | "cloudflare_infra_error"
  | "invalid_gateway_response"
  | "schema_validation_failed"
  | "auth_rejected"
  | "authorization_rejected"
  | "protocol_incompatible"
  | "rate_limited"
  | "quota_exhausted"
  | "timeout"
  | "cancelled";

export class GatewayClientError extends Error {
  readonly code: GatewayErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly source?: GatewayErrorSource;
  readonly provider?: string;
  readonly scope?: string;
  readonly usage?: GatewayErrorUsage;
  readonly failureKind?: GatewayClientFailureKind;
  readonly timeoutStage?: GatewayTimeoutStage;
  readonly upstreamStatus?: number;

  constructor(params: {
    code: GatewayErrorCode;
    message: string;
    status: number;
    retryable: boolean;
    retryAfterMs?: number;
    requestId?: string;
    source?: GatewayErrorSource;
    provider?: string;
    scope?: string;
    usage?: GatewayErrorUsage;
    failureKind?: GatewayClientFailureKind;
    timeoutStage?: GatewayTimeoutStage;
    upstreamStatus?: number;
  }) {
    super(params.message);
    this.name = "GatewayClientError";
    this.code = params.code;
    this.status = params.status;
    this.retryable = params.retryable;
    if (params.retryAfterMs !== undefined)
      this.retryAfterMs = params.retryAfterMs;
    if (params.requestId !== undefined) this.requestId = params.requestId;
    if (params.source !== undefined) this.source = params.source;
    if (params.provider !== undefined) this.provider = params.provider;
    if (params.scope !== undefined) this.scope = params.scope;
    if (params.usage !== undefined) this.usage = params.usage;
    if (params.failureKind !== undefined) this.failureKind = params.failureKind;
    if (params.timeoutStage !== undefined)
      this.timeoutStage = params.timeoutStage;
    if (params.upstreamStatus !== undefined) {
      this.upstreamStatus = params.upstreamStatus;
    }
  }

  toDetail(): GatewayErrorDetail {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterMs !== undefined
        ? { retryAfterMs: this.retryAfterMs }
        : {}),
      ...(this.source !== undefined ? { source: this.source } : {}),
      ...(this.provider !== undefined ? { provider: this.provider } : {}),
      ...(this.scope !== undefined ? { scope: this.scope } : {}),
      ...(this.timeoutStage !== undefined
        ? { timeoutStage: this.timeoutStage }
        : {}),
      ...(this.usage !== undefined ? { usage: this.usage } : {}),
    };
  }
}

export class ResponseSizeLimitError extends Error {
  constructor() {
    super("Gateway response exceeded byte limit");
    this.name = "ResponseSizeLimitError";
  }
}

const ENVELOPE_FAILURE_KINDS: Partial<
  Record<GatewayErrorCode, GatewayClientFailureKind>
> = {
  AUTHENTICATION_FAILED: "auth_rejected",
  AUTHORIZATION_FAILED: "authorization_rejected",
  PROTOCOL_INCOMPATIBLE: "protocol_incompatible",
  QUOTA_EXCEEDED: "quota_exhausted",
  RATE_LIMIT_EXCEEDED: "rate_limited",
  PROVIDER_TIMEOUT: "timeout",
  REQUEST_CANCELLED: "cancelled",
};

export function classifyEnvelopeFailureKind(
  code: GatewayErrorCode,
): GatewayClientFailureKind {
  return ENVELOPE_FAILURE_KINDS[code] ?? "gateway_http_error";
}

const STATUS_FALLBACK_CODES: Readonly<Record<number, GatewayErrorCode>> = {
  401: "AUTHENTICATION_FAILED",
  403: "AUTHORIZATION_FAILED",
  408: "REQUEST_CANCELLED",
  429: "RATE_LIMIT_EXCEEDED",
  502: "UPSTREAM_FAILURE",
  503: "PROVIDER_UNAVAILABLE",
  504: "PROVIDER_TIMEOUT",
};

export function fallbackErrorCode(status: number): GatewayErrorCode {
  return (
    STATUS_FALLBACK_CODES[status] ??
    (status >= 400 && status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR")
  );
}

export function isCloudflareInfrastructureError(
  response: Response,
  trimmedBody: string,
  hasGatewayRequestId: boolean,
): boolean {
  if (response.status >= 520 && response.status <= 530) return true;
  if (hasGatewayRequestId) return false;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) return false;
  if (/^error code:\s*\d{3,4}\b/i.test(trimmedBody)) return true;
  const hasCfRay = Boolean(response.headers.get("cf-ray")?.trim());
  const serverHeader = response.headers.get("server")?.toLowerCase() ?? "";
  return (
    response.status >= 500 && (hasCfRay || serverHeader.includes("cloudflare"))
  );
}

export function gatewayTimeoutError(
  timeoutStage: GatewayTimeoutStage,
  meta: { upstreamStatus?: number; requestId?: string } = {},
): GatewayClientError {
  return new GatewayClientError({
    code: "PROVIDER_TIMEOUT",
    message: "Gateway request timed out.",
    status: 504,
    ...(meta.upstreamStatus !== undefined
      ? { upstreamStatus: meta.upstreamStatus }
      : {}),
    ...(meta.requestId !== undefined ? { requestId: meta.requestId } : {}),
    retryable: true,
    source: "client",
    failureKind: "timeout",
    timeoutStage,
    usage: { upstreamDispatched: true, uncertain: true },
  });
}

export function unexpectedOperationError(
  providerId: string,
  requestId?: string,
): GatewayClientError {
  return new GatewayClientError({
    code: "UPSTREAM_INVALID_RESPONSE",
    message: "Unexpected Gateway operation response.",
    status: 502,
    upstreamStatus: 200,
    ...(requestId !== undefined ? { requestId } : {}),
    retryable: false,
    source: "client",
    provider: providerId,
    failureKind: "schema_validation_failed",
    usage: { upstreamDispatched: true, uncertain: true },
  });
}
