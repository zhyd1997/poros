import {
  type GatewayErrorCode,
  type GatewayErrorDetail,
  type GatewayErrorSource,
  type GatewayErrorUsage,
  type GatewayTimeoutStage,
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

export interface GatewayResponseMeta {
  readonly status: number;
  readonly requestId?: string;
}

export interface GatewayClientDependencies {
  fetch?: typeof fetch;
  now?: () => number;
  onResponse?: (meta: GatewayResponseMeta) => void;
  /** Optional caller-owned correlation id forwarded as X-Request-Id / X-Correlation-Id. */
  correlationId?: string;
}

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
    if (params.retryAfterMs !== undefined) {
      this.retryAfterMs = params.retryAfterMs;
    }
    if (params.requestId !== undefined) {
      this.requestId = params.requestId;
    }
    if (params.source !== undefined) {
      this.source = params.source;
    }
    if (params.provider !== undefined) {
      this.provider = params.provider;
    }
    if (params.scope !== undefined) {
      this.scope = params.scope;
    }
    if (params.usage !== undefined) {
      this.usage = params.usage;
    }
    if (params.failureKind !== undefined) {
      this.failureKind = params.failureKind;
    }
    if (params.timeoutStage !== undefined) {
      this.timeoutStage = params.timeoutStage;
    }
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

export function abortReasonOf(signal: AbortSignal): unknown {
  return (
    signal.reason ?? new DOMException("Gateway request aborted", "AbortError")
  );
}

export function raceWithSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(abortReasonOf(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(abortReasonOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

const SAFE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function sanitizeRequestId(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return SAFE_REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

export async function readBoundedText(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw abortReasonOf(signal);
  }
  if (!response.body) {
    throw new Error("Empty Gateway response body");
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let deferredRelease = false;
  try {
    for (;;) {
      const { done, value } = await raceWithSignal(reader.read(), signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) {
        throw new ResponseSizeLimitError();
      }
      text += decoder.decode(value, { stream: true });
    }
    if (signal.aborted) {
      throw abortReasonOf(signal);
    }
    return text + decoder.decode();
  } catch (error) {
    if (signal.aborted) {
      // Trigger cancellation without letting a stalled cancel() block completion past deadline.
      deferredRelease = true;
      void reader
        .cancel()
        .catch(() => {})
        .finally(() => {
          try {
            reader.releaseLock();
          } catch {
            // Stream lock already released.
          }
        });
    } else {
      await reader.cancel().catch(() => {});
    }
    throw error;
  } finally {
    if (!deferredRelease) {
      try {
        reader.releaseLock();
      } catch {
        // Stream lock already released.
      }
    }
  }
}

export async function readBoundedJson(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<unknown> {
  const text = await readBoundedText(response, byteLimit, signal);
  return JSON.parse(text);
}

export function isCloudflareInfrastructureError(
  response: Response,
  trimmedBody: string,
  hasGatewayRequestId: boolean,
): boolean {
  if (response.status >= 520 && response.status <= 530) {
    return true;
  }
  if (hasGatewayRequestId) {
    return false;
  }
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    return false;
  }
  if (/^error code:\s*\d{3,4}\b/i.test(trimmedBody)) {
    return true;
  }
  const hasCfRay = Boolean(response.headers.get("cf-ray")?.trim());
  const serverHeader = response.headers.get("server")?.toLowerCase() ?? "";
  return (
    response.status >= 500 && (hasCfRay || serverHeader.includes("cloudflare"))
  );
}

export function classifyEnvelopeFailureKind(
  code: GatewayErrorCode,
): GatewayClientFailureKind {
  if (code === "AUTHENTICATION_FAILED") return "auth_rejected";
  if (code === "AUTHORIZATION_FAILED") return "authorization_rejected";
  if (code === "PROTOCOL_INCOMPATIBLE") return "protocol_incompatible";
  if (code === "QUOTA_EXCEEDED") return "quota_exhausted";
  if (code === "RATE_LIMIT_EXCEEDED") return "rate_limited";
  if (code === "PROVIDER_TIMEOUT") return "timeout";
  if (code === "REQUEST_CANCELLED") return "cancelled";
  return "gateway_http_error";
}

export function parseRetryAfterHeader(
  header: string | null,
  nowMs: number,
): number | undefined {
  if (header === null) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Number(trimmed) * 1000);
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, parsed - nowMs));
  }
  return undefined;
}

export function fallbackErrorCode(status: number): GatewayErrorCode {
  if (status === 401) return "AUTHENTICATION_FAILED";
  if (status === 403) return "AUTHORIZATION_FAILED";
  if (status === 408) return "REQUEST_CANCELLED";
  if (status === 429) return "RATE_LIMIT_EXCEEDED";
  if (status === 504) return "PROVIDER_TIMEOUT";
  if (status === 503) return "PROVIDER_UNAVAILABLE";
  if (status === 502) return "UPSTREAM_FAILURE";
  if (status >= 400 && status < 500) return "INVALID_REQUEST";
  return "INTERNAL_ERROR";
}

export interface RawGatewayResponse {
  readonly data: unknown;
  readonly status: number;
  readonly requestId?: string;
}
