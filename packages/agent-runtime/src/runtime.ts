import {
  GatewayClient,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { PublicationVerifier, SearchClock } from "@workspace/core";
import type { ProviderRuntimeDependencies } from "@workspace/providers";
import { buildAgentCapabilities } from "./agent-capabilities.js";
import type { ResolvedExecutionConfig } from "./config.js";
import { AgentRuntimeError } from "./config.js";
import { collectRuntimeSecrets } from "./execution.js";
import { resolveEffectiveProviderMaxTimeouts } from "./execution-bounds.js";
import { createRequestLifecycle } from "./lifecycle.js";
import { resolveHostBounds, type AgentHostBounds } from "./limits.js";
import {
  createOperationContext,
  type OperationContext,
} from "./operation-context.js";
import { discoverGatewayCapabilities } from "./capability-resolution.js";
import {
  buildDirectProviderCatalog,
  buildFixtureProviderCatalog,
  buildGatewayProviderCatalog,
} from "./provider-catalog.js";
import {
  applyExecutionProfile,
  assertProfileAuthorization,
} from "./profile-selection.js";
import type { ProjectedSearchResult } from "./projection.js";
import { validateAgentRequest } from "./request-validation.js";
import { executeSearchPlan } from "./search-execution.js";
import { assertSearchExecutable } from "./search-planning.js";
import { throwOnFatalSearchInput } from "./input-validation.js";
import {
  POROS_VERSION,
  listProvidersInputSchema,
  type AgentCapabilitiesResult,
  type AgentSearchInput,
  type ExecutionMode,
  type ListProvidersInput,
  type ListProvidersResult,
  type ValidateRequestResult,
} from "./schemas.js";

function resolveGatewayTimeoutMs(
  hostBounds: AgentHostBounds,
  capabilities: CapabilitiesResponse | undefined,
  defaultTimeout: number,
  minProviderTimeoutMs: number | undefined,
): number {
  const providerTimeouts = Object.values(
    resolveEffectiveProviderMaxTimeouts(hostBounds, capabilities),
  );
  return Math.min(
    hostBounds.maxProviderTimeoutMs,
    Math.max(defaultTimeout, minProviderTimeoutMs ?? 0, ...providerTimeouts),
  );
}

export interface AgentCallContext {
  readonly signal?: AbortSignal;
  /**
   * Optional absolute UTC epoch deadline (ms) for the enclosing host request
   * lifecycle. Never resets across auth, validation, search, or response stages.
   */
  readonly deadlineAtMs?: number;
  /**
   * Optional per-request Gateway Bearer token (e.g., forwarded from an HTTP
   * Authorization header in remote MCP Workers). Never accepted from tool input.
   */
  readonly gatewayToken?: string;
  /**
   * Optional pre-verified Gateway capabilities snapshot for this single request.
   */
  readonly gatewayCapabilities?: CapabilitiesResponse;
  /**
   * Optional wire-byte measurer (e.g., MCP CallToolResult + text summary +
   * JSON-RPC/SSE framing overhead) used by deterministic result fitting.
   */
  readonly measureResponseBytes?: (candidate: ProjectedSearchResult) => number;
}

export type AgentRuntimeAuthMetadata = Readonly<
  AgentCapabilitiesResult["authentication"]
>;

export interface AgentRuntimeOptions {
  readonly executionConfig: ResolvedExecutionConfig;
  readonly availableExecutionModes?: readonly ExecutionMode[];
  readonly hostBounds?: Partial<AgentHostBounds>;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly directLlmOptions?: Record<string, unknown>;
  readonly fixtureLlmQueries?: Readonly<Record<string, string[]>>;
  readonly gatewayBaseUrlOverride?: string;
  readonly allowInsecureLocalhost?: boolean;
  readonly gatewayDeps?: GatewayClientDependencies;
  readonly providerDeps?: Partial<ProviderRuntimeDependencies>;
  readonly publicationVerifier?: PublicationVerifier;
  readonly llmFetch?: typeof fetch;
  readonly clock?: SearchClock;
  readonly authMetadata?: AgentRuntimeAuthMetadata;
  readonly version?: string;
}

export class AgentRuntime {
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly version: string;
  readonly #options: AgentRuntimeOptions;

  constructor(options: AgentRuntimeOptions) {
    this.#options = options;
    this.executionMode = options.executionConfig.mode;
    this.hostBounds = resolveHostBounds(options.hostBounds);
    this.version = options.version ?? POROS_VERSION;
  }

  #nowMs(): number {
    return (
      this.#options.clock?.now() ??
      this.#options.gatewayDeps?.now?.() ??
      Date.now()
    );
  }

  #createOperation(
    context: AgentCallContext | undefined,
    deadlineMs: number,
    messages: {
      readonly cancelled: string;
      readonly timeout: string;
      readonly unavailable: string;
    },
  ): OperationContext {
    const lifecycle = createRequestLifecycle({
      signal: context?.signal,
      deadlineAtMs: context?.deadlineAtMs,
      deadlineMs,
      now: () => this.#nowMs(),
    });
    return createOperationContext({
      call: context,
      lifecycle,
      discover: (activeLifecycle, call) =>
        this.#discoverGatewayCapabilities(activeLifecycle, call, messages),
    });
  }

  #callContextWithCapabilities(
    operation: OperationContext,
  ): AgentCallContext | undefined {
    const capabilities = operation.peekCapabilities();
    if (!operation.call && !capabilities) return undefined;
    return {
      ...operation.call,
      ...(capabilities ? { gatewayCapabilities: capabilities } : {}),
    };
  }

  async #discoverGatewayCapabilities(
    lifecycle: OperationContext["lifecycle"],
    context: AgentCallContext | undefined,
    messages: {
      readonly cancelled: string;
      readonly timeout: string;
      readonly unavailable: string;
    },
  ): Promise<CapabilitiesResponse | undefined> {
    return discoverGatewayCapabilities({
      executionMode: this.executionMode,
      lifecycle,
      context,
      secrets: this.getRedactSecrets(context),
      resolveClient: (call, remainingMs) =>
        this.#resolveGatewayClient(
          call as AgentCallContext | undefined,
          remainingMs,
        ),
      messages,
    });
  }

  getRedactSecrets(context?: AgentCallContext): string[] {
    return collectRuntimeSecrets({
      executionConfig: this.#options.executionConfig,
      extraSecrets: context?.gatewayToken ? [context.gatewayToken] : undefined,
      directEnv: this.#options.directEnv,
    });
  }

  #resolveGatewayClient(
    context?: AgentCallContext,
    remainingDeadlineMs?: number,
    minProviderTimeoutMs?: number,
  ): GatewayClient {
    if (this.#options.executionConfig.mode !== "gateway") {
      throw new AgentRuntimeError({
        code: "CONFIGURATION_ERROR",
        message: "Gateway client is only available in gateway mode.",
      });
    }

    const boundTimeout = (baseTimeoutMs: number) => {
      if (remainingDeadlineMs === undefined) return baseTimeoutMs;
      return Math.max(
        100,
        Math.min(baseTimeoutMs, Math.floor(remainingDeadlineMs)),
      );
    };

    const perRequestToken = context?.gatewayToken?.trim();
    const baseUrl =
      this.#options.gatewayBaseUrlOverride ??
      this.#options.executionConfig.gateway?.baseUrl;

    if (perRequestToken && baseUrl) {
      const capLimits = context?.gatewayCapabilities?.limits;
      const defaultTimeout = capLimits
        ? Math.min(this.hostBounds.maxTimeoutMs, capLimits.maxTimeoutMs)
        : this.hostBounds.maxTimeoutMs;
      const baseTimeout = resolveGatewayTimeoutMs(
        this.hostBounds,
        context?.gatewayCapabilities,
        defaultTimeout,
        minProviderTimeoutMs,
      );
      const maxResponseBytes =
        capLimits?.maxResponseBodyBytes ??
        this.#options.executionConfig.gateway?.maxResponseBytes ??
        Math.max(this.hostBounds.maxResponseBytes, 2 * 1024 * 1024);
      return new GatewayClient(
        {
          baseUrl,
          token: perRequestToken,
          allowInsecureLocalhost:
            this.#options.allowInsecureLocalhost ??
            baseUrl.startsWith("http://"),
          timeoutMs: boundTimeout(baseTimeout),
          maxResponseBytes,
        },
        this.#options.gatewayDeps,
      );
    }

    if (this.#options.executionConfig.gateway) {
      const capLimits = context?.gatewayCapabilities?.limits;
      const defaultTimeout = Math.min(
        this.#options.executionConfig.gateway.timeoutMs,
        this.hostBounds.maxTimeoutMs,
        ...(capLimits ? [capLimits.maxTimeoutMs] : []),
      );
      const baseTimeout = resolveGatewayTimeoutMs(
        this.hostBounds,
        context?.gatewayCapabilities,
        defaultTimeout,
        minProviderTimeoutMs,
      );
      return new GatewayClient(
        {
          baseUrl: this.#options.executionConfig.gateway.baseUrl,
          token: this.#options.executionConfig.gateway.token,
          allowInsecureLocalhost:
            this.#options.executionConfig.gateway.baseUrl.startsWith("http://"),
          timeoutMs: boundTimeout(baseTimeout),
          maxResponseBytes: Math.min(
            this.#options.executionConfig.gateway.maxResponseBytes,
            ...(capLimits ? [capLimits.maxResponseBodyBytes] : []),
          ),
        },
        this.#options.gatewayDeps,
      );
    }

    throw new AgentRuntimeError({
      code: "CONFIGURATION_ERROR",
      message:
        this.#options.executionConfig.configError ??
        "Gateway mode requires POROS_GATEWAY_URL and POROS_GATEWAY_TOKEN (no fallback to direct mode).",
      status: 401,
    });
  }

  async #profile(
    input: AgentSearchInput,
    context?: AgentCallContext,
    checkGateway = true,
    operation?: OperationContext,
  ) {
    assertProfileAuthorization({
      input,
      checkGateway,
      executionMode: this.executionMode,
      gatewayCapabilitiesPresent: Boolean(context?.gatewayCapabilities),
    });
    if (!input.profile) {
      return { ...input, providers: input.providers };
    }
    if (
      operation &&
      this.executionMode === "gateway" &&
      (checkGateway || context?.gatewayCapabilities)
    ) {
      await operation.getCapabilities();
    }
    const catalog = await this.listProviders(
      { includeUnsupported: false },
      operation ? this.#callContextWithCapabilities(operation) : context,
    );
    return applyExecutionProfile({
      input,
      catalog,
      executionMode: this.executionMode,
      hostBounds: this.hostBounds,
      defaultProviderOptions: this.#options.defaultProviderOptions,
      directEnv: this.#options.directEnv,
    });
  }

  getCapabilities(context?: AgentCallContext): AgentCapabilitiesResult {
    return buildAgentCapabilities({
      executionMode: this.executionMode,
      hostBounds: this.hostBounds,
      version: this.version,
      availableExecutionModes: this.#options.availableExecutionModes,
      authMetadata: this.#options.authMetadata,
      gatewayCapabilities: context?.gatewayCapabilities,
    });
  }

  async listProviders(
    rawInput: ListProvidersInput = {},
    context?: AgentCallContext,
  ): Promise<ListProvidersResult> {
    const parsedInput = listProvidersInputSchema.safeParse(rawInput ?? {});
    if (!parsedInput.success) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Invalid arguments for poros_list_providers.",
      });
    }
    const includeUnsupported = parsedInput.data.includeUnsupported ?? true;
    const secrets = this.getRedactSecrets(context);

    if (this.executionMode === "gateway") {
      const ownedOperation = context?.gatewayCapabilities
        ? undefined
        : this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
            cancelled: "Request was cancelled.",
            timeout: "Request exceeded configured lifecycle deadline.",
            unavailable: "Unable to query Poros Gateway capabilities.",
          });
      try {
        const capabilities =
          context?.gatewayCapabilities ??
          (await ownedOperation?.getCapabilities());
        if (!capabilities) {
          throw new AgentRuntimeError({
            code: "GATEWAY_UNAVAILABLE",
            message: "Unable to query Poros Gateway capabilities.",
            retryable: true,
          });
        }
        return buildGatewayProviderCatalog({
          capabilities,
          hostBounds: this.hostBounds,
          defaultProviderOptions: this.#options.defaultProviderOptions,
          includeUnsupported,
          secrets,
          effectiveProviderMaxTimeouts: resolveEffectiveProviderMaxTimeouts(
            this.hostBounds,
            capabilities,
          ),
        });
      } finally {
        ownedOperation?.dispose();
      }
    }

    if (this.executionMode === "fixture") {
      return buildFixtureProviderCatalog({
        hostBounds: this.hostBounds,
        includeUnsupported,
      });
    }

    return buildDirectProviderCatalog({
      hostBounds: this.hostBounds,
      includeUnsupported,
      defaultProviderOptions: this.#options.defaultProviderOptions,
      directEnv: this.#options.directEnv,
      effectiveProviderMaxTimeouts: resolveEffectiveProviderMaxTimeouts(
        this.hostBounds,
      ),
    });
  }

  async validateRequest(
    rawInput: unknown,
    context?: AgentCallContext,
  ): Promise<ValidateRequestResult> {
    return validateAgentRequest({
      rawInput,
      context,
      executionMode: this.executionMode,
      hostBounds: this.hostBounds,
      secrets: this.getRedactSecrets(context),
      defaultProviderOptions: this.#options.defaultProviderOptions,
      nowMs: () => this.#nowMs(),
      createOperation: () =>
        this.executionMode === "gateway"
          ? this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
              cancelled: "Validation was cancelled.",
              timeout: "Validation exceeded configured lifecycle deadline.",
              unavailable: "Unable to reach Poros Gateway for validation.",
            })
          : undefined,
      profile: (input, checkGateway, operation) =>
        this.#profile(input, context, checkGateway, operation),
    });
  }

  async search(
    rawInput: AgentSearchInput | unknown,
    context?: AgentCallContext,
  ): Promise<ProjectedSearchResult> {
    const secrets = this.getRedactSecrets(context);
    const parsedInput = throwOnFatalSearchInput(rawInput, secrets);

    const operation =
      this.executionMode === "gateway" && parsedInput.profile
        ? this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
            cancelled: "Request was cancelled.",
            timeout: "Request exceeded configured lifecycle deadline.",
            unavailable: "Unable to query Poros Gateway capabilities.",
          })
        : undefined;
    let input: AgentSearchInput;
    try {
      input = await this.#profile(parsedInput, context, true, operation);
    } catch (error) {
      operation?.dispose();
      throw error;
    }
    const discoveredCapabilities = operation?.peekCapabilities();
    operation?.dispose();

    const gatewayCaps =
      this.executionMode === "gateway"
        ? (discoveredCapabilities ?? context?.gatewayCapabilities)
        : undefined;
    const plan = assertSearchExecutable({
      input,
      uniqueProviders: [...new Set(input.providers)],
      hostBounds: this.hostBounds,
      executionMode: this.executionMode,
      gatewayCaps,
      defaultProviderOptions: this.#options.defaultProviderOptions,
      fixtureLlmQueries: this.#options.fixtureLlmQueries,
      directLlmOptions: this.#options.directLlmOptions,
    });

    return executeSearchPlan({
      plan,
      context,
      secrets,
      hostBounds: this.hostBounds,
      executionMode: this.executionMode,
      executionConfig: this.#options.executionConfig,
      nowMs: () => this.#nowMs(),
      clock: this.#options.clock,
      directEnv: this.#options.directEnv,
      gatewayDeps: this.#options.gatewayDeps,
      providerDeps: this.#options.providerDeps,
      publicationVerifier: this.#options.publicationVerifier,
      llmFetch: this.#options.llmFetch,
      resolveGatewayClient: (remainingMs, minProviderTimeoutMs) =>
        this.#resolveGatewayClient(context, remainingMs, minProviderTimeoutMs),
    });
  }
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntime(options);
}
