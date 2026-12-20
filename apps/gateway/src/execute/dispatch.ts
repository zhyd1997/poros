import {
  GATEWAY_LIMITS,
  type GatewayExecuteRequest,
} from "@workspace/gateway-contracts";
import type { GatewayRuntimeConfig } from "../config.js";
import type { ProviderCredentials } from "../credentials/resolver.js";
import {
  instantiateGatewayQueryExpander,
  instantiateGatewaySearchProvider,
} from "../providers/registry.js";

export async function dispatchSearchAttempt(params: {
  readonly execRequest: Extract<GatewayExecuteRequest, { operation: "search" }>;
  readonly providerId: string;
  readonly credentials: ProviderCredentials;
  readonly fetchImpl: typeof fetch;
  readonly now: () => Date;
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
}) {
  const adapter = instantiateGatewaySearchProvider({
    providerId: params.providerId,
    options: params.execRequest.input.options,
    credentials: params.credentials,
    fetchImpl: params.fetchImpl,
    now: params.now,
  });
  return adapter.searchPage(params.execRequest.input.query, {
    cursor: params.execRequest.input.cursor,
    limit: Math.min(params.execRequest.input.limit, GATEWAY_LIMITS.maxPageSize),
    signal: params.signal,
    timeoutMs: params.timeoutMs,
    ...(params.execRequest.input.unit !== undefined
      ? { unit: params.execRequest.input.unit }
      : {}),
  });
}

export async function dispatchExpandAttempt(params: {
  readonly execRequest: Extract<GatewayExecuteRequest, { operation: "expand" }>;
  readonly runtimeConfig: GatewayRuntimeConfig;
  readonly credentials: ProviderCredentials;
  readonly fetchImpl: typeof fetch;
  readonly signal: AbortSignal;
}) {
  const expander = instantiateGatewayQueryExpander({
    config: params.runtimeConfig,
    model: params.execRequest.input.model,
    credentials: params.credentials,
    fetchImpl: params.fetchImpl,
  });
  return expander.expand(params.execRequest.input.query, {
    model: params.execRequest.input.model,
    signal: params.signal,
  });
}
