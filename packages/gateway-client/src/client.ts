import { attachSearchableContent } from "@workspace/core";
import {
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
  type GatewayExecuteRequest,
  type GatewayExecuteResponse,
  type HealthResponse,
  type SearchExecuteResponse,
} from "@workspace/gateway-contracts";
import {
  validateGatewayClientConfig,
  type GatewayClientConfig,
  type ValidatedGatewayClientConfig,
} from "./config.js";

export interface GatewayClientDependencies {
  fetch?: typeof fetch;
  now?: () => number;
}

export class GatewayClientError extends Error {
  readonly code: GatewayErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(params: {
    code: GatewayErrorCode;
    message: string;
    status: number;
    retryable: boolean;
    retryAfterMs?: number;
    requestId?: string;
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
  }

  toDetail(): GatewayErrorDetail {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterMs !== undefined
        ? { retryAfterMs: this.retryAfterMs }
        : {}),
    };
  }
}

async function readBoundedJson(
  response: Response,
  byteLimit: number,
): Promise<unknown> {
  if (!response.body) {
    throw new Error("Empty Gateway response body");
  }
  const reader = response.body.getReader();
  let bytes = 0;
  let text = "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > byteLimit) {
        throw new Error("Gateway response exceeded byte limit");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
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
  if (status === 429) return "RATE_LIMIT_EXCEEDED";
  if (status === 504) return "PROVIDER_TIMEOUT";
  if (status === 503) return "PROVIDER_UNAVAILABLE";
  if (status === 502) return "UPSTREAM_FAILURE";
  if (status >= 400 && status < 500) return "INVALID_REQUEST";
  return "INTERNAL_ERROR";
}

export class GatewayClient {
  readonly config: ValidatedGatewayClientConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  constructor(
    config: GatewayClientConfig,
    deps: GatewayClientDependencies = {},
  ) {
    this.config = validateGatewayClientConfig(config);
    this.#fetch = deps.fetch ?? fetch;
    this.#now = deps.now ?? (() => Date.now());
  }

  async #request(
    path: string,
    init: {
      method: "GET" | "POST";
      authenticated: boolean;
      body?: string;
      signal?: AbortSignal;
    },
  ): Promise<unknown> {
    if (init.signal?.aborted) {
      throw init.signal.reason ?? new Error("Gateway request aborted");
    }

    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), this.config.timeoutMs);
    const combinedSignal = init.signal
      ? AbortSignal.any([init.signal, timeout.signal])
      : timeout.signal;

    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (init.authenticated) {
      headers.Authorization = "Bearer " + this.config.token;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    let response: Response;
    try {
      response = await this.#fetch(this.config.baseUrl + path, {
        method: init.method,
        headers,
        ...(init.body !== undefined ? { body: init.body } : {}),
        signal: combinedSignal,
        redirect: "manual",
        credentials: "omit",
      });
    } catch {
      if (init.signal?.aborted) {
        throw init.signal.reason ?? new Error("Gateway request aborted");
      }
      if (timeout.signal.aborted) {
        throw new GatewayClientError({
          code: "PROVIDER_TIMEOUT",
          message: "Gateway request timed out.",
          status: 504,
          retryable: true,
        });
      }
      throw new GatewayClientError({
        code: "PROVIDER_UNAVAILABLE",
        message: "Gateway is unreachable.",
        status: 503,
        retryable: true,
      });
    } finally {
      clearTimeout(timer);
    }

    // Never follow redirects so Bearer credentials are never forwarded to another origin.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Gateway returned an unexpected redirect.",
        status: response.status,
        retryable: false,
      });
    }

    if (!response.ok) {
      let rawBody: unknown;
      try {
        rawBody = await readBoundedJson(
          response,
          Math.min(this.config.maxResponseBytes, 64 * 1024),
        );
      } catch {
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
          retryable: detail.retryable,
          retryAfterMs: detail.retryAfterMs ?? retryAfterMs,
          requestId: parsedEnvelope.data.requestId,
        });
      }
      const code = fallbackErrorCode(response.status);
      throw new GatewayClientError({
        code,
        message: "Gateway request failed with HTTP " + response.status + ".",
        status: response.status,
        retryable: response.status === 429 || response.status >= 500,
        retryAfterMs,
      });
    }

    try {
      return await readBoundedJson(response, this.config.maxResponseBytes);
    } catch {
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Gateway returned an invalid JSON payload.",
        status: 502,
        retryable: false,
      });
    }
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const raw = await this.#request("/health", {
      method: "GET",
      authenticated: false,
      signal,
    });
    const parsed = healthResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Gateway health response failed schema validation.",
        status: 502,
        retryable: false,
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
    const parsed = capabilitiesResponseSchema.safeParse(raw);
    if (!parsed.success) {
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Gateway capabilities response failed schema validation.",
        status: 502,
        retryable: false,
      });
    }
    return parsed.data;
  }

  async execute(
    providerId: string,
    request: GatewayExecuteRequest,
    signal?: AbortSignal,
  ): Promise<GatewayExecuteResponse> {
    const validProvider = gatewayProviderIdSchema.safeParse(providerId);
    if (!validProvider.success) {
      throw new GatewayClientError({
        code: "INVALID_REQUEST",
        message: "Invalid provider identifier.",
        status: 400,
        retryable: false,
      });
    }
    const validRequest = gatewayExecuteRequestSchema.safeParse(request);
    if (!validRequest.success) {
      throw new GatewayClientError({
        code: "INVALID_REQUEST",
        message: "Invalid Gateway execute request payload.",
        status: 400,
        retryable: false,
      });
    }

    const raw = await this.#request(
      "/v1/providers/" + encodeURIComponent(validProvider.data) + "/execute",
      {
        method: "POST",
        authenticated: true,
        body: JSON.stringify(validRequest.data),
        signal,
      },
    );

    const parsed = gatewayExecuteResponseSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.provider !== validProvider.data ||
      parsed.data.operation !== validRequest.data.operation
    ) {
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Gateway execute response failed schema validation.",
        status: 502,
        retryable: false,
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
  ): Promise<SearchExecuteResponse> {
    const response = await this.execute(providerId, request, signal);
    if (response.operation !== "search") {
      throw new GatewayClientError({
        code: "UPSTREAM_FAILURE",
        message: "Unexpected Gateway operation response.",
        status: 502,
        retryable: false,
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
        code: "UPSTREAM_FAILURE",
        message: "Unexpected Gateway operation response.",
        status: 502,
        retryable: false,
      });
    }
    return response;
  }
}
