import {
  GatewayClient,
  GatewayClientError,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import {
  mapGatewayClientError,
  mapLifecycleInterruption,
} from "./error-mapping.js";
import {
  createRequestLifecycle,
  raceWithSignal,
  type RequestLifecycle,
} from "./lifecycle.js";
import { providerTimeoutCeilingFor, type AgentHostBounds } from "./limits.js";
import type { AgentCallContext } from "./runtime.js";

export function computeEffectiveProviderMaxTimeouts(
  hostBounds: AgentHostBounds,
  gatewayCaps?: CapabilitiesResponse,
): Record<string, number> {
  const effectiveMaxTimeout = gatewayCaps
    ? Math.min(hostBounds.maxTimeoutMs, gatewayCaps.limits.maxTimeoutMs)
    : hostBounds.maxTimeoutMs;
  const out: Record<string, number> = {};
  const candidateIds = new Set<string>([
    ...Object.keys(hostBounds.providerMaxTimeouts),
    ...Object.keys(gatewayCaps?.limits.providerMaxTimeoutMs ?? {}),
  ]);
  for (const id of candidateIds) {
    const hostCeiling = providerTimeoutCeilingFor(hostBounds, id);
    const gatewayCeiling = gatewayCaps
      ? (gatewayCaps.limits.providerMaxTimeoutMs?.[id] ??
        gatewayCaps.limits.maxTimeoutMs)
      : hostCeiling;
    const effective = Math.max(
      100,
      Math.min(hostCeiling, gatewayCeiling, hostBounds.maxProviderTimeoutMs),
    );
    if (effective !== effectiveMaxTimeout) {
      out[id] = effective;
    }
  }
  return out;
}

export interface GatewayClientFactoryParams {
  readonly executionConfig: ResolvedExecutionConfig;
  readonly hostBounds: AgentHostBounds;
  readonly gatewayBaseUrlOverride?: string;
  readonly allowInsecureLocalhost?: boolean;
  readonly gatewayDeps?: GatewayClientDependencies;
}

interface ResolveClientOptions {
  readonly context?: AgentCallContext;
  readonly capabilities?: CapabilitiesResponse;
  readonly remainingDeadlineMs?: number;
  readonly minProviderTimeoutMs?: number;
}

function boundTimeoutMs(baseMs: number, remainingMs?: number): number {
  if (remainingMs === undefined) return baseMs;
  return Math.max(100, Math.min(baseMs, Math.floor(remainingMs)));
}

function computeBaseTimeout(
  factory: GatewayClientFactoryParams,
  defaultTimeout: number,
  providerTimeouts: readonly number[],
  minProviderTimeoutMs = 0,
): number {
  return Math.min(
    factory.hostBounds.maxProviderTimeoutMs,
    Math.max(defaultTimeout, minProviderTimeoutMs, ...providerTimeouts),
  );
}

function buildPerRequestGatewayClient(
  factory: GatewayClientFactoryParams,
  gatewayConfig: Extract<ResolvedExecutionConfig, { mode: "gateway" }>,
  baseUrl: string,
  token: string,
  options: ResolveClientOptions,
): GatewayClient {
  const caps = options.capabilities ?? options.context?.gatewayCapabilities;
  const capLimits = caps?.limits;
  const providerTimeouts = Object.values(
    computeEffectiveProviderMaxTimeouts(factory.hostBounds, caps),
  );
  const defaultTimeout = capLimits
    ? Math.min(factory.hostBounds.maxTimeoutMs, capLimits.maxTimeoutMs)
    : factory.hostBounds.maxTimeoutMs;
  const baseTimeout = computeBaseTimeout(
    factory,
    defaultTimeout,
    providerTimeouts,
    options.minProviderTimeoutMs,
  );
  const maxResponseBytes =
    capLimits?.maxResponseBodyBytes ??
    gatewayConfig.gateway?.maxResponseBytes ??
    Math.max(factory.hostBounds.maxResponseBytes, 2 * 1024 * 1024);
  return new GatewayClient(
    {
      baseUrl,
      token,
      allowInsecureLocalhost:
        factory.allowInsecureLocalhost ?? baseUrl.startsWith("http://"),
      timeoutMs: boundTimeoutMs(baseTimeout, options.remainingDeadlineMs),
      maxResponseBytes,
    },
    factory.gatewayDeps,
  );
}

function buildConfiguredGatewayClient(
  factory: GatewayClientFactoryParams,
  configured: NonNullable<
    Extract<ResolvedExecutionConfig, { mode: "gateway" }>["gateway"]
  >,
  options: ResolveClientOptions,
): GatewayClient {
  const caps = options.capabilities ?? options.context?.gatewayCapabilities;
  const capLimits = caps?.limits;
  const providerTimeouts = Object.values(
    computeEffectiveProviderMaxTimeouts(factory.hostBounds, caps),
  );
  const defaultTimeout = Math.min(
    configured.timeoutMs,
    factory.hostBounds.maxTimeoutMs,
    ...(capLimits ? [capLimits.maxTimeoutMs] : []),
  );
  const baseTimeout = computeBaseTimeout(
    factory,
    defaultTimeout,
    providerTimeouts,
    options.minProviderTimeoutMs,
  );
  return new GatewayClient(
    {
      baseUrl: configured.baseUrl,
      token: configured.token,
      allowInsecureLocalhost: configured.baseUrl.startsWith("http://"),
      timeoutMs: boundTimeoutMs(baseTimeout, options.remainingDeadlineMs),
      maxResponseBytes: Math.min(
        configured.maxResponseBytes,
        ...(capLimits ? [capLimits.maxResponseBodyBytes] : []),
      ),
    },
    factory.gatewayDeps,
  );
}

function resolveOperationGatewayClient(
  factory: GatewayClientFactoryParams,
  options: ResolveClientOptions,
): GatewayClient {
  if (factory.executionConfig.mode !== "gateway") {
    throw new AgentRuntimeError({
      code: "CONFIGURATION_ERROR",
      message: "Gateway client is only available in gateway mode.",
    });
  }
  const perRequestToken = options.context?.gatewayToken?.trim();
  const baseUrl =
    factory.gatewayBaseUrlOverride ?? factory.executionConfig.gateway?.baseUrl;
  if (perRequestToken && baseUrl) {
    return buildPerRequestGatewayClient(
      factory,
      factory.executionConfig,
      baseUrl,
      perRequestToken,
      options,
    );
  }
  if (factory.executionConfig.gateway) {
    return buildConfiguredGatewayClient(
      factory,
      factory.executionConfig.gateway,
      options,
    );
  }
  throw new AgentRuntimeError({
    code: "CONFIGURATION_ERROR",
    message:
      factory.executionConfig.configError ??
      "Gateway mode requires POROS_GATEWAY_URL and POROS_GATEWAY_TOKEN (no fallback to direct mode).",
    status: 401,
  });
}

export interface OperationContext {
  readonly lifecycle: RequestLifecycle;
  readonly callContext: AgentCallContext | undefined;
  readonly secrets: readonly string[];
  readonly peekCapabilities: () => CapabilitiesResponse | undefined;
  readonly getCapabilities: () => Promise<CapabilitiesResponse>;
  readonly createGatewayClient: (
    minProviderTimeoutMs?: number,
  ) => GatewayClient;
  readonly dispose: () => void;
}

export interface CreateOperationContextParams {
  readonly factory: GatewayClientFactoryParams;
  readonly callContext?: AgentCallContext;
  readonly secrets: readonly string[];
  readonly deadlineMs: number;
  readonly now: () => number;
  readonly stageMessages: {
    readonly cancelled: string;
    readonly timeout: string;
    readonly unavailable: string;
  };
}

/**
 * Request-scoped operation context owning a single non-resetting lifecycle
 * controller and lazy memoization of at most one Gateway capabilities request.
 */
export function createOperationContext(
  params: CreateOperationContextParams,
): OperationContext {
  const lifecycle = createRequestLifecycle({
    signal: params.callContext?.signal,
    deadlineAtMs: params.callContext?.deadlineAtMs,
    deadlineMs: params.deadlineMs,
    now: params.now,
  });
  let cachedCaps = params.callContext?.gatewayCapabilities;
  let inFlightCaps: Promise<CapabilitiesResponse> | undefined;
  let disposed = false;

  const assertActive = () => {
    if (lifecycle.isCallerCancelled()) {
      throw new AgentRuntimeError({
        code: "REQUEST_CANCELLED",
        message: params.stageMessages.cancelled,
        status: 408,
      });
    }
    if (lifecycle.isTimedOut()) {
      throw new AgentRuntimeError({
        code: "REQUEST_TIMEOUT",
        message: params.stageMessages.timeout,
        status: 504,
      });
    }
  };

  const fetchCapabilities = async (): Promise<CapabilitiesResponse> => {
    const client = resolveOperationGatewayClient(params.factory, {
      context: params.callContext,
      remainingDeadlineMs: lifecycle.remainingMs(),
    });
    try {
      const result = await raceWithSignal(
        client.capabilities(lifecycle.signal),
        lifecycle.signal,
      );
      if (!disposed) cachedCaps = result;
      return result;
    } catch (error) {
      const interrupted = mapLifecycleInterruption(
        error,
        lifecycle,
        params.callContext?.signal,
        params.stageMessages,
      );
      if (interrupted) throw interrupted;
      if (error instanceof GatewayClientError) {
        throw mapGatewayClientError(error, params.secrets);
      }
      throw new AgentRuntimeError({
        code: "GATEWAY_UNAVAILABLE",
        message: params.stageMessages.unavailable,
        retryable: true,
      });
    }
  };

  const getCapabilities = async (): Promise<CapabilitiesResponse> => {
    if (cachedCaps) return cachedCaps;
    if (inFlightCaps) return inFlightCaps;
    assertActive();
    inFlightCaps = fetchCapabilities();
    return inFlightCaps;
  };

  return {
    lifecycle,
    callContext: params.callContext,
    secrets: params.secrets,
    peekCapabilities: () => cachedCaps,
    getCapabilities,
    createGatewayClient: (minProviderTimeoutMs?: number) =>
      resolveOperationGatewayClient(params.factory, {
        context: params.callContext,
        capabilities: cachedCaps,
        remainingDeadlineMs: lifecycle.remainingMs(),
        minProviderTimeoutMs,
      }),
    dispose: () => {
      disposed = true;
      cachedCaps = undefined;
      inFlightCaps = undefined;
      lifecycle.dispose();
    },
  };
}
