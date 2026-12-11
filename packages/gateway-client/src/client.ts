import { attachSearchableContent } from "@workspace/core";
import {
  GATEWAY_LIMITS,
  capabilitiesResponseSchema,
  gatewayErrorEnvelopeSchema,
  gatewayExecuteRequestSchema,
  gatewayExecuteResponseSchema,
  gatewayProviderIdSchema,
  healthResponseSchema,
  redactSecretText,
  type CapabilitiesResponse,
  type ExpandExecuteResponse,
  type GatewayErrorCode,
  type GatewayErrorDetail,
  type GatewayErrorSource,
  type GatewayErrorUsage,
  type GatewayExecuteRequest,
  type GatewayExecuteResponse,
  type GatewayTimeoutStage,
  type HealthResponse,
  type SearchExecuteResponse,
} from "@workspace/gateway-contracts";
import {
  validateGatewayClientConfig,
  type GatewayClientConfig,
  type ValidatedGatewayClientConfig,
} from "./config.js";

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

import { sanitizeCorrelationId } from "@workspace/gateway-contracts";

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

class ResponseSizeLimitError extends Error {
  constructor() {
    super("Gateway response exceeded byte limit");
    this.name = "ResponseSizeLimitError";
  }
}

function abortReasonOf(signal: AbortSignal): unknown {
  return (
    signal.reason ?? new DOMException("Gateway request aborted", "AbortError")
  );
}

function raceWithSignal<T>(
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

function sanitizeRequestId(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  return SAFE_REQUEST_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

async function readBoundedText(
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

async function readBoundedJson(
  response: Response,
  byteLimit: number,
  signal: AbortSignal,
): Promise<unknown> {
  const text = await readBoundedText(response, byteLimit, signal);
  return JSON.parse(text);
}

function isCloudflareInfrastructureError(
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

function classifyEnvelopeFailureKind(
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

function parseRetryAfterHeader(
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

function fallbackErrorCode(status: number): GatewayErrorCode {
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

interface RawGatewayResponse {
  readonly data: unknown;
  readonly status: number;
  readonly requestId?: string;
}

export class GatewayClient {
  readonly config: ValidatedGatewayClientConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #onResponse?: (meta: GatewayResponseMeta) => void;
  readonly #correlationId?: string;

  constructor(
    config: GatewayClientConfig,
    deps: GatewayClientDependencies = {},
  ) {
    this.config = validateGatewayClientConfig(config);
    this.#fetch = deps.fetch ?? ((input, init) => fetch(input, init));
    this.#now = deps.now ?? (() => Date.now());
    this.#onResponse = deps.onResponse;
    this.#correlationId = sanitizeCorrelationId(deps.correlationId);
  }

  async #request(
    path: string,
    init: {
      method: "GET" | "POST";
      authenticated: boolean;
      body?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      correlationId?: string;
    },
  ): Promise<RawGatewayResponse> {
    if (init.signal?.aborted) {
      throw abortReasonOf(init.signal);
    }

    const effectiveTimeoutMs =
      init.timeoutMs !== undefined
        ? Math.max(
            100,
            Math.min(
              Math.floor(init.timeoutMs),
              GATEWAY_LIMITS.maxProviderTimeoutMs,
            ),
          )
        : this.config.timeoutMs;

    const timeout = new AbortController();
    const timer = setTimeout(
      () =>
        timeout.abort(
          new DOMException("Gateway request timed out", "TimeoutError"),
        ),
      effectiveTimeoutMs,
    );
    const combinedSignal = init.signal
      ? AbortSignal.any([init.signal, timeout.signal])
      : timeout.signal;

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (path === "/v1/capabilities")
      headers["Poros-Capability-Features"] = "profiles";
    if (init.authenticated) {
      headers.Authorization = "Bearer " + this.config.token;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const correlationId =
      sanitizeCorrelationId(init.correlationId) ?? this.#correlationId;
    if (correlationId) {
      // Forward caller correlation without claiming it as the Gateway request id.
      headers["X-Correlation-Id"] = correlationId;
      headers["X-Request-Id"] = correlationId;
    }

    try {
      let response: Response;
      try {
        const fetchPromise = this.#fetch(this.config.baseUrl + path, {
          method: init.method,
          headers,
          ...(init.body !== undefined ? { body: init.body } : {}),
          signal: combinedSignal,
          redirect: "manual",
          credentials: "omit",
        });
        // Prevent late-resolving non-cooperative transports from leaking streams or unhandled rejections.
        void fetchPromise.then(
          (lateResponse) => {
            if (combinedSignal.aborted) {
              void lateResponse.body?.cancel().catch(() => {});
            }
          },
          () => {},
        );
        response = await raceWithSignal(fetchPromise, combinedSignal);
      } catch {
        if (init.signal?.aborted) {
          throw abortReasonOf(init.signal);
        }
        if (timeout.signal.aborted) {
          throw new GatewayClientError({
            code: "PROVIDER_TIMEOUT",
            message: "Gateway request timed out.",
            status: 504,
            retryable: true,
            source: "client",
            failureKind: "timeout",
            timeoutStage: "gateway_connect",
            usage: { upstreamDispatched: true, uncertain: true },
          });
        }
        throw new GatewayClientError({
          code: "PROVIDER_UNAVAILABLE",
          message: "Gateway is unreachable.",
          status: 503,
          retryable: true,
          source: "client",
          failureKind: "transport_error",
          usage: { upstreamDispatched: false, requests: 0 },
        });
      }

      const headerRequestId = sanitizeRequestId(
        response.headers.get("x-request-id"),
      );
      this.#onResponse?.({
        status: response.status,
        ...(headerRequestId !== undefined
          ? { requestId: headerRequestId }
          : {}),
      });

      // Never follow redirects so Bearer credentials are never forwarded to another origin.
      if (response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => {});
        throw new GatewayClientError({
          code: "UPSTREAM_FAILURE",
          message: "Gateway returned an unexpected redirect.",
          status: response.status,
          upstreamStatus: response.status,
          ...(headerRequestId !== undefined
            ? { requestId: headerRequestId }
            : {}),
          retryable: false,
          source: "client",
          failureKind: "invalid_gateway_response",
          usage: { upstreamDispatched: false, requests: 0 },
        });
      }

      if (!response.ok) {
        let rawText = "";
        let rawBody: unknown;
        try {
          rawText = await readBoundedText(
            response,
            Math.min(this.config.maxResponseBytes, 64 * 1024),
            combinedSignal,
          );
          try {
            rawBody = JSON.parse(rawText);
          } catch {
            rawBody = undefined;
          }
        } catch {
          if (init.signal?.aborted) {
            throw abortReasonOf(init.signal);
          }
          if (timeout.signal.aborted) {
            throw new GatewayClientError({
              code: "PROVIDER_TIMEOUT",
              message: "Gateway request timed out.",
              status: 504,
              upstreamStatus: response.status,
              ...(headerRequestId !== undefined
                ? { requestId: headerRequestId }
                : {}),
              retryable: true,
              source: "client",
              failureKind: "timeout",
              timeoutStage: "gateway_response_body",
              usage: { upstreamDispatched: true, uncertain: true },
            });
          }
          rawBody = undefined;
        }

        const parsedEnvelope = gatewayErrorEnvelopeSchema.safeParse(rawBody);
        const retryAfterMs = parseRetryAfterHeader(
          response.headers.get("retry-after"),
          this.#now(),
        );
        if (parsedEnvelope.success) {
          const detail = parsedEnvelope.data.error;
          throw new GatewayClientError({
            code: detail.code,
            message: redactSecretText(detail.message, [this.config.token]),
            status: response.status,
            upstreamStatus: response.status,
            retryable: detail.retryable,
            retryAfterMs: detail.retryAfterMs ?? retryAfterMs,
            requestId: parsedEnvelope.data.requestId,
            source: detail.source,
            provider: detail.provider,
            scope: detail.scope,
            timeoutStage: detail.timeoutStage,
            usage: detail.usage,
            failureKind: classifyEnvelopeFailureKind(detail.code),
          });
        }
        const code = fallbackErrorCode(response.status);
        const failureKind: GatewayClientFailureKind =
          isCloudflareInfrastructureError(
            response,
            rawText.trim(),
            headerRequestId !== undefined,
          )
            ? "cloudflare_infra_error"
            : rawBody === undefined
              ? "invalid_gateway_response"
              : "gateway_http_error";
        throw new GatewayClientError({
          code,
          message: "Gateway request failed with HTTP " + response.status + ".",
          status: response.status,
          upstreamStatus: response.status,
          ...(headerRequestId !== undefined
            ? { requestId: headerRequestId }
            : {}),
          retryable:
            response.status === 429 ||
            response.status === 408 ||
            [500, 502, 503, 504].includes(response.status),
          retryAfterMs,
          source: "gateway",
          failureKind,
          usage:
            response.status >= 500
              ? { upstreamDispatched: true, uncertain: true }
              : { upstreamDispatched: false, requests: 0 },
        });
      }

      try {
        const data = await readBoundedJson(
          response,
          this.config.maxResponseBytes,
          combinedSignal,
        );
        return {
          data,
          status: response.status,
          ...(headerRequestId !== undefined
            ? { requestId: headerRequestId }
            : {}),
        };
      } catch (error) {
        if (init.signal?.aborted) {
          throw abortReasonOf(init.signal);
        }
        if (timeout.signal.aborted) {
          throw new GatewayClientError({
            code: "PROVIDER_TIMEOUT",
            message: "Gateway request timed out.",
            status: 504,
            upstreamStatus: response.status,
            ...(headerRequestId !== undefined
              ? { requestId: headerRequestId }
              : {}),
            retryable: true,
            source: "client",
            failureKind: "timeout",
            timeoutStage: "gateway_response_body",
            usage: { upstreamDispatched: true, uncertain: true },
          });
        }
        if (error instanceof ResponseSizeLimitError) {
          throw new GatewayClientError({
            code: "UPSTREAM_INVALID_RESPONSE",
            message: "Gateway response exceeded size limit.",
            status: 502,
            upstreamStatus: response.status,
            ...(headerRequestId !== undefined
              ? { requestId: headerRequestId }
              : {}),
            retryable: false,
            source: "client",
            failureKind: "invalid_gateway_response",
            usage: { upstreamDispatched: true, uncertain: true },
          });
        }
        throw new GatewayClientError({
          code: "UPSTREAM_INVALID_RESPONSE",
          message: "Gateway returned an invalid JSON payload.",
          status: 502,
          upstreamStatus: response.status,
          ...(headerRequestId !== undefined
            ? { requestId: headerRequestId }
            : {}),
          retryable: false,
          source: "client",
          failureKind: "invalid_gateway_response",
          usage: { upstreamDispatched: true, uncertain: true },
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const raw = await this.#request("/health", {
      method: "GET",
      authenticated: false,
      signal,
    });
    const parsed = healthResponseSchema.safeParse(raw.data);
    if (!parsed.success) {
      throw new GatewayClientError({
        code: "UPSTREAM_INVALID_RESPONSE",
        message: "Gateway health response failed schema validation.",
        status: 502,
        upstreamStatus: raw.status,
        ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
        retryable: false,
        source: "client",
        failureKind: "schema_validation_failed",
        usage: { upstreamDispatched: false, requests: 0 },
      });
    }
    return parsed.data;
  }

  async capabilities(signal?: AbortSignal): Promise<CapabilitiesResponse> {
    const raw = await this.#request("/v1/capabilities", {
      method: "GET",
      authenticated: true,
      signal,
    });
    const parsed = capabilitiesResponseSchema.safeParse(raw.data);
    if (!parsed.success) {
      throw new GatewayClientError({
        code: "UPSTREAM_INVALID_RESPONSE",
        message: "Gateway capabilities response failed schema validation.",
        status: 502,
        upstreamStatus: raw.status,
        ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
        retryable: false,
        source: "client",
        failureKind: "schema_validation_failed",
        usage: { upstreamDispatched: false, requests: 0 },
      });
    }
    return parsed.data;
  }

  async execute(
    providerId: string,
    request: GatewayExecuteRequest,
    signal?: AbortSignal,
    options?: { timeoutMs?: number },
  ): Promise<GatewayExecuteResponse> {
    const validProvider = gatewayProviderIdSchema.safeParse(providerId);
    if (!validProvider.success) {
      throw new GatewayClientError({
        code: "INVALID_REQUEST",
        message: "Invalid provider identifier.",
        status: 400,
        retryable: false,
        source: "client",
        usage: { upstreamDispatched: false, requests: 0 },
      });
    }
    const validRequest = gatewayExecuteRequestSchema.safeParse(request);
    if (!validRequest.success) {
      throw new GatewayClientError({
        code: "INVALID_REQUEST",
        message: "Invalid Gateway execute request payload.",
        status: 400,
        retryable: false,
        source: "client",
        provider: validProvider.data,
        usage: { upstreamDispatched: false, requests: 0 },
      });
    }

    const raw = await this.#request(
      "/v1/providers/" + encodeURIComponent(validProvider.data) + "/execute",
      {
        method: "POST",
        authenticated: true,
        body: JSON.stringify(validRequest.data),
        signal,
        ...(options?.timeoutMs !== undefined
          ? { timeoutMs: options.timeoutMs }
          : {}),
      },
    );

    const parsed = gatewayExecuteResponseSchema.safeParse(raw.data);
    if (
      !parsed.success ||
      parsed.data.provider !== validProvider.data ||
      parsed.data.operation !== validRequest.data.operation
    ) {
      throw new GatewayClientError({
        code: "UPSTREAM_INVALID_RESPONSE",
        message: "Gateway execute response failed schema validation.",
        status: 502,
        upstreamStatus: raw.status,
        ...(raw.requestId !== undefined ? { requestId: raw.requestId } : {}),
        retryable: false,
        source: "client",
        provider: validProvider.data,
        failureKind: "schema_validation_failed",
        usage: { upstreamDispatched: true, uncertain: true },
      });
    }

    // Re-attach bounded searchable content to opportunities for Direct/Gateway ranking parity.
    if (
      parsed.data.operation === "search" &&
      parsed.data.data.searchableContents
    ) {
      for (const [indexKey, text] of Object.entries(
        parsed.data.data.searchableContents,
      )) {
        const idx = Number(indexKey);
        const job = parsed.data.data.opportunities[idx];
        if (job) {
          attachSearchableContent(job, text);
        }
      }
      delete parsed.data.data.searchableContents;
    }

    return parsed.data;
  }

  async executeSearch(
    providerId: string,
    request: Extract<GatewayExecuteRequest, { operation: "search" }>,
    signal?: AbortSignal,
    options?: { timeoutMs?: number },
  ): Promise<SearchExecuteResponse> {
    const response = await this.execute(providerId, request, signal, options);
    if (response.operation !== "search") {
      throw new GatewayClientError({
        code: "UPSTREAM_INVALID_RESPONSE",
        message: "Unexpected Gateway operation response.",
        status: 502,
        upstreamStatus: 200,
        requestId: response.requestId,
        retryable: false,
        source: "client",
        provider: providerId,
        failureKind: "schema_validation_failed",
        usage: { upstreamDispatched: true, uncertain: true },
      });
    }
    return response;
  }

  async executeExpand(
    providerId: string,
    request: Extract<GatewayExecuteRequest, { operation: "expand" }>,
    signal?: AbortSignal,
  ): Promise<ExpandExecuteResponse> {
    const response = await this.execute(providerId, request, signal);
    if (response.operation !== "expand") {
      throw new GatewayClientError({
        code: "UPSTREAM_INVALID_RESPONSE",
        message: "Unexpected Gateway operation response.",
        status: 502,
        upstreamStatus: 200,
        requestId: response.requestId,
        retryable: false,
        source: "client",
        provider: providerId,
        failureKind: "schema_validation_failed",
        usage: { upstreamDispatched: true, uncertain: true },
      });
    }
    return response;
  }
}
