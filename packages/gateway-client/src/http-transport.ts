import {
  GATEWAY_LIMITS,
  gatewayErrorEnvelopeSchema,
  redactSecretText,
  sanitizeCorrelationId,
} from "@workspace/gateway-contracts";
import type { ValidatedGatewayClientConfig } from "./config.js";
import {
  GatewayClientError,
  ResponseSizeLimitError,
  classifyEnvelopeFailureKind,
  fallbackErrorCode,
  gatewayTimeoutError,
  isCloudflareInfrastructureError,
  type GatewayClientFailureKind,
} from "./errors.js";
import {
  abortReasonOf,
  parseRetryAfterHeader,
  raceWithSignal,
  readBoundedJson,
  readBoundedText,
  sanitizeRequestId,
} from "./stream-reader.js";

export interface RawGatewayResponse {
  readonly data: unknown;
  readonly status: number;
  readonly requestId?: string;
}

export interface GatewayTransportInit {
  method: "GET" | "POST";
  authenticated: boolean;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  correlationId?: string;
}

export interface GatewayTransportContext {
  readonly config: ValidatedGatewayClientConfig;
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly onResponse?: (meta: { status: number; requestId?: string }) => void;
  readonly defaultCorrelationId?: string;
}

function buildHeaders(
  path: string,
  init: GatewayTransportInit,
  ctx: GatewayTransportContext,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (path === "/v1/capabilities") {
    headers["Poros-Capability-Features"] = "profiles";
  }
  if (init.authenticated) headers.Authorization = "Bearer " + ctx.config.token;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const correlationId =
    sanitizeCorrelationId(init.correlationId) ?? ctx.defaultCorrelationId;
  if (correlationId) {
    headers["X-Correlation-Id"] = correlationId;
    headers["X-Request-Id"] = correlationId;
  }
  return headers;
}

async function fetchGatewayResponse(params: {
  url: string;
  init: GatewayTransportInit;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  timeoutSignal: AbortSignal;
  combinedSignal: AbortSignal;
}): Promise<Response> {
  try {
    const fetchPromise = params.fetchImpl(params.url, {
      method: params.init.method,
      headers: params.headers,
      ...(params.init.body !== undefined ? { body: params.init.body } : {}),
      signal: params.combinedSignal,
      redirect: "manual",
      credentials: "omit",
    });
    void fetchPromise.then(
      (lateResponse) => {
        if (params.combinedSignal.aborted) {
          void lateResponse.body?.cancel().catch(() => {});
        }
      },
      () => {},
    );
    return await raceWithSignal(fetchPromise, params.combinedSignal);
  } catch {
    if (params.init.signal?.aborted) throw abortReasonOf(params.init.signal);
    if (params.timeoutSignal.aborted) {
      throw gatewayTimeoutError("gateway_connect");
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
}

async function readErrorPayload(
  response: Response,
  ctx: GatewayTransportContext,
  signals: {
    caller?: AbortSignal;
    timeout: AbortSignal;
    combined: AbortSignal;
  },
  requestId?: string,
): Promise<{ rawText: string; rawBody: unknown }> {
  try {
    const rawText = await readBoundedText(
      response,
      Math.min(ctx.config.maxResponseBytes, 64 * 1024),
      signals.combined,
    );
    try {
      return { rawText, rawBody: JSON.parse(rawText) };
    } catch {
      return { rawText, rawBody: undefined };
    }
  } catch {
    if (signals.caller?.aborted) throw abortReasonOf(signals.caller);
    if (signals.timeout.aborted) {
      throw gatewayTimeoutError("gateway_response_body", {
        upstreamStatus: response.status,
        requestId,
      });
    }
    return { rawText: "", rawBody: undefined };
  }
}

async function throwNonOkResponse(
  response: Response,
  ctx: GatewayTransportContext,
  signals: {
    caller?: AbortSignal;
    timeout: AbortSignal;
    combined: AbortSignal;
  },
  requestId?: string,
): Promise<never> {
  const { rawText, rawBody } = await readErrorPayload(
    response,
    ctx,
    signals,
    requestId,
  );
  const parsedEnvelope = gatewayErrorEnvelopeSchema.safeParse(rawBody);
  const retryAfterMs = parseRetryAfterHeader(
    response.headers.get("retry-after"),
    ctx.now(),
  );
  if (parsedEnvelope.success) {
    const detail = parsedEnvelope.data.error;
    throw new GatewayClientError({
      code: detail.code,
      message: redactSecretText(detail.message, [ctx.config.token]),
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
  const failureKind: GatewayClientFailureKind = isCloudflareInfrastructureError(
    response,
    rawText.trim(),
    requestId !== undefined,
  )
    ? "cloudflare_infra_error"
    : rawBody === undefined
      ? "invalid_gateway_response"
      : "gateway_http_error";
  throw new GatewayClientError({
    code: fallbackErrorCode(response.status),
    message: "Gateway request failed with HTTP " + response.status + ".",
    status: response.status,
    upstreamStatus: response.status,
    ...(requestId !== undefined ? { requestId } : {}),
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

async function readSuccessResponse(
  response: Response,
  ctx: GatewayTransportContext,
  signals: {
    caller?: AbortSignal;
    timeout: AbortSignal;
    combined: AbortSignal;
  },
  requestId?: string,
): Promise<RawGatewayResponse> {
  try {
    const data = await readBoundedJson(
      response,
      ctx.config.maxResponseBytes,
      signals.combined,
    );
    return {
      data,
      status: response.status,
      ...(requestId !== undefined ? { requestId } : {}),
    };
  } catch (error) {
    if (signals.caller?.aborted) throw abortReasonOf(signals.caller);
    if (signals.timeout.aborted) {
      throw gatewayTimeoutError("gateway_response_body", {
        upstreamStatus: response.status,
        requestId,
      });
    }
    const isTooLarge = error instanceof ResponseSizeLimitError;
    throw new GatewayClientError({
      code: "UPSTREAM_INVALID_RESPONSE",
      message: isTooLarge
        ? "Gateway response exceeded size limit."
        : "Gateway returned an invalid JSON payload.",
      status: 502,
      upstreamStatus: response.status,
      ...(requestId !== undefined ? { requestId } : {}),
      retryable: false,
      source: "client",
      failureKind: "invalid_gateway_response",
      usage: { upstreamDispatched: true, uncertain: true },
    });
  }
}

export async function performGatewayRequest(
  path: string,
  init: GatewayTransportInit,
  ctx: GatewayTransportContext,
): Promise<RawGatewayResponse> {
  if (init.signal?.aborted) throw abortReasonOf(init.signal);
  const timeoutMs =
    init.timeoutMs !== undefined
      ? Math.max(
          100,
          Math.min(
            Math.floor(init.timeoutMs),
            GATEWAY_LIMITS.maxProviderTimeoutMs,
          ),
        )
      : ctx.config.timeoutMs;
  const timeout = new AbortController();
  const timer = setTimeout(
    () =>
      timeout.abort(
        new DOMException("Gateway request timed out", "TimeoutError"),
      ),
    timeoutMs,
  );
  const combined = init.signal
    ? AbortSignal.any([init.signal, timeout.signal])
    : timeout.signal;
  const signals = { caller: init.signal, timeout: timeout.signal, combined };

  try {
    const response = await fetchGatewayResponse({
      url: ctx.config.baseUrl + path,
      init,
      headers: buildHeaders(path, init, ctx),
      fetchImpl: ctx.fetchImpl,
      timeoutSignal: timeout.signal,
      combinedSignal: combined,
    });
    const requestId = sanitizeRequestId(response.headers.get("x-request-id"));
    ctx.onResponse?.({
      status: response.status,
      ...(requestId !== undefined ? { requestId } : {}),
    });
    if (response.status >= 300 && response.status < 400) {
      void response.body?.cancel().catch(() => {});
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Gateway returned an unexpected redirect.",
        status: response.status,
        upstreamStatus: response.status,
        ...(requestId !== undefined ? { requestId } : {}),
        retryable: false,
        source: "client",
        failureKind: "invalid_gateway_response",
        usage: { upstreamDispatched: false, requests: 0 },
      });
    }
    if (!response.ok) {
      return await throwNonOkResponse(response, ctx, signals, requestId);
    }
    return await readSuccessResponse(response, ctx, signals, requestId);
  } finally {
    clearTimeout(timer);
  }
}
