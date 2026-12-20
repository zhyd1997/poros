import {
  GATEWAY_LIMITS,
  gatewayErrorEnvelopeSchema,
  redactSecretText,
  sanitizeCorrelationId,
} from "@workspace/gateway-contracts";
import type { ValidatedGatewayClientConfig } from "./config.js";
import {
  abortReasonOf,
  classifyEnvelopeFailureKind,
  fallbackErrorCode,
  GatewayClientError,
  isCloudflareInfrastructureError,
  parseRetryAfterHeader,
  raceWithSignal,
  readBoundedJson,
  readBoundedText,
  ResponseSizeLimitError,
  sanitizeRequestId,
  type GatewayClientFailureKind,
  type GatewayResponseMeta,
  type RawGatewayResponse,
} from "./client-support.js";

export interface GatewayRequestContext {
  readonly config: ValidatedGatewayClientConfig;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly onResponse?: (meta: GatewayResponseMeta) => void;
  readonly correlationId?: string;
}

export interface GatewayRequestInit {
  method: "GET" | "POST";
  authenticated: boolean;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  correlationId?: string;
}

function requestIdField(requestId: string | undefined) {
  return requestId !== undefined ? { requestId } : {};
}

function prepareGatewayTimeout(
  ctx: GatewayRequestContext,
  init: GatewayRequestInit,
): {
  timeout: AbortController;
  timer: ReturnType<typeof setTimeout>;
  combinedSignal: AbortSignal;
} {
  const effectiveTimeoutMs =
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
    effectiveTimeoutMs,
  );
  const combinedSignal = init.signal
    ? AbortSignal.any([init.signal, timeout.signal])
    : timeout.signal;
  return { timeout, timer, combinedSignal };
}

function prepareGatewayHeaders(
  ctx: GatewayRequestContext,
  path: string,
  init: GatewayRequestInit,
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (path === "/v1/capabilities")
    headers["Poros-Capability-Features"] = "profiles";
  if (init.authenticated) {
    headers.Authorization = "Bearer " + ctx.config.token;
  }
  if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const correlationId =
    sanitizeCorrelationId(init.correlationId) ?? ctx.correlationId;
  if (correlationId) {
    // Forward caller correlation without claiming it as the Gateway request id.
    headers["X-Correlation-Id"] = correlationId;
    headers["X-Request-Id"] = correlationId;
  }
  return headers;
}

async function dispatchGatewayRequest(
  ctx: GatewayRequestContext,
  path: string,
  init: GatewayRequestInit,
  headers: Record<string, string>,
  timeout: AbortController,
  combinedSignal: AbortSignal,
): Promise<Response> {
  try {
    const fetchPromise = ctx.fetch(ctx.config.baseUrl + path, {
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
    return await raceWithSignal(fetchPromise, combinedSignal);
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
}

function throwRedirectError(
  response: Response,
  headerRequestId: string | undefined,
): never {
  void response.body?.cancel().catch(() => {});
  throw new GatewayClientError({
    code: "UPSTREAM_FAILURE",
    message: "Gateway returned an unexpected redirect.",
    status: response.status,
    upstreamStatus: response.status,
    ...requestIdField(headerRequestId),
    retryable: false,
    source: "client",
    failureKind: "invalid_gateway_response",
    usage: { upstreamDispatched: false, requests: 0 },
  });
}

async function readGatewayErrorBody(
  response: Response,
  ctx: GatewayRequestContext,
  init: GatewayRequestInit,
  timeout: AbortController,
  combinedSignal: AbortSignal,
  headerRequestId: string | undefined,
): Promise<{ rawText: string; rawBody: unknown }> {
  let rawText = "";
  let rawBody: unknown;
  try {
    rawText = await readBoundedText(
      response,
      Math.min(ctx.config.maxResponseBytes, 64 * 1024),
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
        ...requestIdField(headerRequestId),
        retryable: true,
        source: "client",
        failureKind: "timeout",
        timeoutStage: "gateway_response_body",
        usage: { upstreamDispatched: true, uncertain: true },
      });
    }
    rawBody = undefined;
  }
  return { rawText, rawBody };
}

async function throwGatewayHttpError(
  response: Response,
  ctx: GatewayRequestContext,
  init: GatewayRequestInit,
  timeout: AbortController,
  combinedSignal: AbortSignal,
  headerRequestId: string | undefined,
): Promise<never> {
  const { rawText, rawBody } = await readGatewayErrorBody(
    response,
    ctx,
    init,
    timeout,
    combinedSignal,
    headerRequestId,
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
  const code = fallbackErrorCode(response.status);
  const failureKind: GatewayClientFailureKind = isCloudflareInfrastructureError(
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
    ...requestIdField(headerRequestId),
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

async function readGatewaySuccessBody(
  response: Response,
  ctx: GatewayRequestContext,
  init: GatewayRequestInit,
  timeout: AbortController,
  combinedSignal: AbortSignal,
  headerRequestId: string | undefined,
): Promise<RawGatewayResponse> {
  try {
    const data = await readBoundedJson(
      response,
      ctx.config.maxResponseBytes,
      combinedSignal,
    );
    return {
      data,
      status: response.status,
      ...requestIdField(headerRequestId),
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
        ...requestIdField(headerRequestId),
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
        ...requestIdField(headerRequestId),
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
      ...requestIdField(headerRequestId),
      retryable: false,
      source: "client",
      failureKind: "invalid_gateway_response",
      usage: { upstreamDispatched: true, uncertain: true },
    });
  }
}

export async function requestGateway(
  ctx: GatewayRequestContext,
  path: string,
  init: GatewayRequestInit,
): Promise<RawGatewayResponse> {
  if (init.signal?.aborted) {
    throw abortReasonOf(init.signal);
  }

  const { timeout, timer, combinedSignal } = prepareGatewayTimeout(ctx, init);
  const headers = prepareGatewayHeaders(ctx, path, init);

  try {
    const response = await dispatchGatewayRequest(
      ctx,
      path,
      init,
      headers,
      timeout,
      combinedSignal,
    );
    const headerRequestId = sanitizeRequestId(
      response.headers.get("x-request-id"),
    );
    ctx.onResponse?.({
      status: response.status,
      ...requestIdField(headerRequestId),
    });

    // Never follow redirects so Bearer credentials are never forwarded to another origin.
    if (response.status >= 300 && response.status < 400) {
      throwRedirectError(response, headerRequestId);
    }
    if (!response.ok) {
      await throwGatewayHttpError(
        response,
        ctx,
        init,
        timeout,
        combinedSignal,
        headerRequestId,
      );
    }
    return await readGatewaySuccessBody(
      response,
      ctx,
      init,
      timeout,
      combinedSignal,
      headerRequestId,
    );
  } finally {
    clearTimeout(timer);
  }
}
