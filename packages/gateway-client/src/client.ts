import { attachSearchableContent } from "@workspace/core";
import {
  capabilitiesResponseSchema,
  gatewayExecuteRequestSchema,
  gatewayExecuteResponseSchema,
  gatewayProviderIdSchema,
  healthResponseSchema,
  type CapabilitiesResponse,
  type ExpandExecuteResponse,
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
import {
  GatewayClientError,
  type GatewayClientDependencies,
  type GatewayResponseMeta,
  type RawGatewayResponse,
} from "./client-support.js";
import { requestGateway } from "./client-request.js";
import { sanitizeCorrelationId } from "@workspace/gateway-contracts";

export {
  GatewayClientError,
  type GatewayClientDependencies,
  type GatewayClientFailureKind,
  type GatewayResponseMeta,
} from "./client-support.js";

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
    return requestGateway(
      {
        config: this.config,
        fetch: this.#fetch,
        now: this.#now,
        onResponse: this.#onResponse,
        correlationId: this.#correlationId,
      },
      path,
      init,
    );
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
