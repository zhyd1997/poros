import { attachSearchableContent } from "@workspace/core";
import {
  capabilitiesResponseSchema,
  gatewayExecuteRequestSchema,
  gatewayExecuteResponseSchema,
  gatewayProviderIdSchema,
  healthResponseSchema,
  sanitizeCorrelationId,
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
  unexpectedOperationError,
  type GatewayClientFailureKind,
} from "./errors.js";
import {
  performGatewayRequest,
  type GatewayTransportContext,
} from "./http-transport.js";

export { GatewayClientError, type GatewayClientFailureKind };

export interface GatewayResponseMeta {
  readonly status: number;
  readonly requestId?: string;
}

export interface GatewayClientDependencies {
  fetch?: typeof fetch;
  now?: () => number;
  onResponse?: (meta: GatewayResponseMeta) => void;
  correlationId?: string;
}

function reattachSearchableContents(response: GatewayExecuteResponse): void {
  if (response.operation !== "search" || !response.data.searchableContents) {
    return;
  }
  for (const [indexKey, text] of Object.entries(
    response.data.searchableContents,
  )) {
    const job = response.data.opportunities[Number(indexKey)];
    if (job) attachSearchableContent(job, text);
  }
  delete response.data.searchableContents;
}

function schemaError(
  message: string,
  meta: { status: number; requestId?: string; provider?: string },
  upstreamDispatched: boolean,
): GatewayClientError {
  return new GatewayClientError({
    code: "UPSTREAM_INVALID_RESPONSE",
    message,
    status: 502,
    upstreamStatus: meta.status,
    ...(meta.requestId !== undefined ? { requestId: meta.requestId } : {}),
    retryable: false,
    source: "client",
    ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
    failureKind: "schema_validation_failed",
    usage: upstreamDispatched
      ? { upstreamDispatched: true, uncertain: true }
      : { upstreamDispatched: false, requests: 0 },
  });
}

export class GatewayClient {
  readonly config: ValidatedGatewayClientConfig;
  readonly #transport: GatewayTransportContext;

  constructor(
    config: GatewayClientConfig,
    deps: GatewayClientDependencies = {},
  ) {
    this.config = validateGatewayClientConfig(config);
    this.#transport = {
      config: this.config,
      fetchImpl: deps.fetch ?? ((input, init) => fetch(input, init)),
      now: deps.now ?? (() => Date.now()),
      onResponse: deps.onResponse,
      defaultCorrelationId: sanitizeCorrelationId(deps.correlationId),
    };
  }

  async health(signal?: AbortSignal): Promise<HealthResponse> {
    const raw = await performGatewayRequest(
      "/health",
      { method: "GET", authenticated: false, signal },
      this.#transport,
    );
    const parsed = healthResponseSchema.safeParse(raw.data);
    if (!parsed.success) {
      throw schemaError(
        "Gateway health response failed schema validation.",
        raw,
        false,
      );
    }
    return parsed.data;
  }

  async capabilities(signal?: AbortSignal): Promise<CapabilitiesResponse> {
    const raw = await performGatewayRequest(
      "/v1/capabilities",
      { method: "GET", authenticated: true, signal },
      this.#transport,
    );
    const parsed = capabilitiesResponseSchema.safeParse(raw.data);
    if (!parsed.success) {
      throw schemaError(
        "Gateway capabilities response failed schema validation.",
        raw,
        false,
      );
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
    const raw = await performGatewayRequest(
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
      this.#transport,
    );
    const parsed = gatewayExecuteResponseSchema.safeParse(raw.data);
    if (
      !parsed.success ||
      parsed.data.provider !== validProvider.data ||
      parsed.data.operation !== validRequest.data.operation
    ) {
      throw schemaError(
        "Gateway execute response failed schema validation.",
        { ...raw, provider: validProvider.data },
        true,
      );
    }
    reattachSearchableContents(parsed.data);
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
      throw unexpectedOperationError(providerId, response.requestId);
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
      throw unexpectedOperationError(providerId, response.requestId);
    }
    return response;
  }
}
