import {
  executionProfiles,
  executionProfileSchema,
  type ExecutionProfile,
} from "@workspace/core";
import {
  EXECUTION_LIMITS,
  describeProviderFilterCapabilities,
  employmentType,
  planFilterPushdown,
  rankingCriterionSchema,
  rankingModeSchema,
  unknownPolicySchema,
  upstreamFilterKeySchema,
  validateProviderExecutionPlan,
  type ExecutionPolicy,
  type PublicationVerifier,
  type SearchClock,
  type SearchResult,
} from "@workspace/core";
import {
  GatewayClient,
  GatewayClientError,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  isGatewayContractCompatible,
  redactSecretText,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import {
  builtInProviders,
  createPublicPagePublicationVerifier,
  findBuiltInProvider,
  webSearchScopeSchema,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import {
  BLOCKED_PROVIDERS,
  createPlannerAdapter,
  findBlockedProvider,
  type LlmRuntimeConfig,
  type ProviderConfigEntry,
} from "./assembly.js";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import { collectRuntimeSecrets, executeAssembledSearch } from "./execution.js";
import {
  mergeProviderOptions,
  resolveProviderEligibility,
  selectAutomaticProviders,
} from "./provider-eligibility.js";
import {
  createRequestLifecycle,
  isAbortError,
  isTimeoutError,
  raceWithSignal,
} from "./lifecycle.js";
import {
  createOperationContext,
  type OperationContext,
} from "./operation-context.js";
import {
  providerTimeoutCeilingFor,
  resolveHostBounds,
  validateHostedProviderOptionCeilings,
  validatePolicyAgainstBounds,
  type AgentHostBounds,
} from "./limits.js";
import {
  RECOMMENDED_RESPONSE_BYTE_BUDGETS,
  projectSearchResult,
  responseProjectionSchema,
  type ProjectedSearchResult,
} from "./projection.js";
import { fitSearchResultToByteLimit } from "./response-budget.js";
import {
  AGENT_SCHEMA_VERSION,
  POROS_VERSION,
  agentSearchInputSchema,
  findForbiddenOptionKey,
  findForbiddenTopLevelKeys,
  listProvidersInputSchema,
  listProvidersResultSchema,
  projectedSearchResultSchema,
  searchResultSchema,
  validateRequestResultSchema,
  type AgentCapabilitiesResult,
  type AgentSearchInput,
  type ExecutionMode,
  type ListProvidersInput,
  type ListProvidersResult,
  type ListProvidersSummary,
  type ProviderPlanValidation,
  type ProviderReasonCode,
  type ProviderStatusEntry,
  type ValidateRequestResult,
  type ValidationIssue,
} from "./schemas.js";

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

const MAX_VALIDATION_INPUT_BYTES = 128 * 1024;

function mapGatewayClientError(
  error: GatewayClientError,
  secrets: readonly string[],
): AgentRuntimeError {
  const message = redactSecretText(error.message, secrets);
  switch (error.code) {
    case "AUTHENTICATION_FAILED":
      return new AgentRuntimeError({
        code: "AUTHENTICATION_FAILED",
        message:
          "Gateway authentication failed. Check your Gateway Bearer token.",
        status: 401,
      });
    case "AUTHORIZATION_FAILED":
      return new AgentRuntimeError({
        code: "AUTHORIZATION_FAILED",
        message: "Gateway principal is not authorized for this operation.",
        status: 403,
      });
    case "PROTOCOL_INCOMPATIBLE":
      return new AgentRuntimeError({
        code: "PROTOCOL_INCOMPATIBLE",
        message:
          message ||
          "Poros client is incompatible with the Gateway contract version.",
        status: 409,
      });
    case "RATE_LIMIT_EXCEEDED":
      return new AgentRuntimeError({
        code: "RATE_LIMIT_EXCEEDED",
        message: "Gateway rate limit exceeded. Retry after the backoff window.",
        retryable: true,
        retryAfterMs: error.retryAfterMs,
        status: 429,
      });
    case "QUOTA_EXCEEDED":
      return new AgentRuntimeError({
        code: "QUOTA_EXCEEDED",
        message: "Gateway daily quota exceeded.",
        retryable: false,
        retryAfterMs: error.retryAfterMs,
        status: 429,
      });
    case "REQUEST_CANCELLED":
      return new AgentRuntimeError({
        code: "REQUEST_CANCELLED",
        message: "Request was cancelled.",
        status: 408,
      });
    case "PROVIDER_TIMEOUT": {
      const details: Record<string, unknown> = {};
      if (error.timeoutStage !== undefined) {
        details.timeoutStage = error.timeoutStage;
      }
      if (error.failureKind !== undefined) {
        details.failureKind = error.failureKind;
      }
      return new AgentRuntimeError({
        code: "REQUEST_TIMEOUT",
        message: message || "Gateway provider request timed out.",
        retryable: error.retryable,
        status: 504,
        ...(Object.keys(details).length > 0 ? { details } : {}),
      });
    }
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
      return new AgentRuntimeError({
        code: "GATEWAY_UNAVAILABLE",
        message: message || "Poros Gateway is unavailable.",
        retryable: error.retryable,
        status: error.status,
        ...(error.failureKind !== undefined
          ? { details: { failureKind: error.failureKind } }
          : {}),
      });
    case "UPSTREAM_INVALID_RESPONSE":
      return new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: message || "Upstream provider returned an invalid response.",
        retryable: false,
        status: 502,
        ...(error.failureKind !== undefined
          ? { details: { failureKind: error.failureKind } }
          : {}),
      });
    default: {
      const details: Record<string, unknown> = {
        gatewayErrorCode: error.code,
      };
      if (error.failureKind !== undefined) {
        details.failureKind = error.failureKind;
      }
      return new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: message || "Gateway execution failed.",
        retryable: error.retryable,
        status: error.status,
        details,
      });
    }
  }
}

function sanitizeDirectReason(
  providerId: string,
  requiresConfig: boolean,
  hasCredentials: boolean,
): string | undefined {
  if (requiresConfig) {
    return `Requires providerOptions.${providerId} configuration (e.g., board tokens).`;
  }
  if (!hasCredentials) {
    return "Provider credentials are not configured in this environment.";
  }
  return undefined;
}

function buildListProvidersSummary(
  providers: readonly ProviderStatusEntry[],
): ListProvidersSummary {
  const selectableSearchProviders: string[] = [];
  const requiresConfigProviders: string[] = [];
  const unauthorizedProviders: string[] = [];
  const disabledProviders: string[] = [];
  const blockedProviders: string[] = [];

  for (const entry of providers) {
    if (entry.status === "available" && entry.operations.includes("search")) {
      selectableSearchProviders.push(entry.id);
    } else if (entry.status === "requires-config") {
      requiresConfigProviders.push(entry.id);
    } else if (entry.status === "unauthorized") {
      unauthorizedProviders.push(entry.id);
    } else if (entry.status === "disabled") {
      disabledProviders.push(entry.id);
    } else if (entry.status === "blocked") {
      blockedProviders.push(entry.id);
    }
  }

  return {
    selectableSearchProviders,
    requiresConfigProviders,
    unauthorizedProviders,
    disabledProviders,
    blockedProviders,
  };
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
    if (this.executionMode !== "gateway") return undefined;
    if (context?.gatewayCapabilities) return context.gatewayCapabilities;
    const secrets = this.getRedactSecrets(context);
    if (lifecycle.isCallerCancelled()) {
      throw new AgentRuntimeError({
        code: "REQUEST_CANCELLED",
        message: messages.cancelled,
        status: 408,
      });
    }
    if (lifecycle.isTimedOut()) {
      throw new AgentRuntimeError({
        code: "REQUEST_TIMEOUT",
        message: messages.timeout,
        status: 504,
      });
    }
    const client = this.#resolveGatewayClient(context, lifecycle.remainingMs());
    try {
      return await raceWithSignal(
        client.capabilities(lifecycle.signal),
        lifecycle.signal,
      );
    } catch (error) {
      if (lifecycle.isCallerCancelled()) {
        throw new AgentRuntimeError({
          code: "REQUEST_CANCELLED",
          message: messages.cancelled,
          status: 408,
        });
      }
      if (lifecycle.isTimedOut() || isTimeoutError(error, lifecycle)) {
        throw new AgentRuntimeError({
          code: "REQUEST_TIMEOUT",
          message: messages.timeout,
          status: 504,
        });
      }
      if (isAbortError(error, context?.signal)) {
        throw new AgentRuntimeError({
          code: "REQUEST_CANCELLED",
          message: messages.cancelled,
          status: 408,
        });
      }
      if (error instanceof GatewayClientError) {
        throw mapGatewayClientError(error, secrets);
      }
      throw new AgentRuntimeError({
        code: "GATEWAY_UNAVAILABLE",
        message: messages.unavailable,
        retryable: true,
      });
    }
  }

  getRedactSecrets(context?: AgentCallContext): string[] {
    return collectRuntimeSecrets({
      executionConfig: this.#options.executionConfig,
      extraSecrets: context?.gatewayToken ? [context.gatewayToken] : undefined,
      directEnv: this.#options.directEnv,
    });
  }

  #resolveEffectiveProviderMaxTimeouts(
    gatewayCaps?: CapabilitiesResponse,
  ): Record<string, number> {
    const effectiveMaxTimeout = gatewayCaps
      ? Math.min(this.hostBounds.maxTimeoutMs, gatewayCaps.limits.maxTimeoutMs)
      : this.hostBounds.maxTimeoutMs;
    const out: Record<string, number> = {};

    const candidateIds = new Set<string>([
      ...Object.keys(this.hostBounds.providerMaxTimeouts),
      ...Object.keys(gatewayCaps?.limits.providerMaxTimeoutMs ?? {}),
    ]);

    for (const id of candidateIds) {
      const hostCeiling = providerTimeoutCeilingFor(this.hostBounds, id);
      const gatewayCeiling = gatewayCaps
        ? (gatewayCaps.limits.providerMaxTimeoutMs?.[id] ??
          gatewayCaps.limits.maxTimeoutMs)
        : hostCeiling;
      const effective = Math.max(
        100,
        Math.min(
          hostCeiling,
          gatewayCeiling,
          this.hostBounds.maxProviderTimeoutMs,
        ),
      );
      if (effective !== effectiveMaxTimeout) {
        out[id] = effective;
      }
    }
    return out;
  }

  #resolveEffectiveBounds(gatewayCaps?: CapabilitiesResponse): AgentHostBounds {
    if (!gatewayCaps) return this.hostBounds;
    const providerMaxTimeouts =
      this.#resolveEffectiveProviderMaxTimeouts(gatewayCaps);
    return {
      ...this.hostBounds,
      maxProviderPageSize: Math.min(
        this.hostBounds.maxProviderPageSize,
        gatewayCaps.limits.maxPageSize,
      ),
      maxTimeoutMs: Math.min(
        this.hostBounds.maxTimeoutMs,
        gatewayCaps.limits.maxTimeoutMs,
      ),
      providerMaxTimeouts,
    };
  }

  #resolveDefaultProviderTimeouts(
    selectedProviders: readonly string[],
    rawExecution: AgentSearchInput["execution"] | undefined,
    boundedPolicy: ExecutionPolicy,
    bounds: AgentHostBounds,
  ): Record<string, number> | undefined {
    const resolved: Record<string, number> = {
      ...boundedPolicy.providerTimeouts,
    };
    const callerSetGlobalTimeout = rawExecution?.timeoutMs !== undefined;
    for (const providerId of selectedProviders) {
      if (resolved[providerId] !== undefined) continue;
      if (callerSetGlobalTimeout) continue;
      const descriptor = findBuiltInProvider(providerId);
      if (!descriptor?.defaultTimeoutMs) continue;
      const ceiling = providerTimeoutCeilingFor(bounds, providerId);
      if (
        descriptor.defaultTimeoutMs > boundedPolicy.timeoutMs &&
        ceiling > boundedPolicy.timeoutMs
      ) {
        resolved[providerId] = Math.min(
          descriptor.defaultTimeoutMs,
          ceiling,
          bounds.maxProviderTimeoutMs,
          boundedPolicy.deadlineMs,
        );
      }
    }
    return Object.keys(resolved).length > 0 ? resolved : undefined;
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
      const providerTimeouts = Object.values(
        this.#resolveEffectiveProviderMaxTimeouts(context?.gatewayCapabilities),
      );
      const baseTimeout = Math.min(
        this.hostBounds.maxProviderTimeoutMs,
        Math.max(
          defaultTimeout,
          minProviderTimeoutMs ?? 0,
          ...providerTimeouts,
        ),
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
      const providerTimeouts = Object.values(
        this.#resolveEffectiveProviderMaxTimeouts(context?.gatewayCapabilities),
      );
      const baseTimeout = Math.min(
        this.hostBounds.maxProviderTimeoutMs,
        Math.max(
          defaultTimeout,
          minProviderTimeoutMs ?? 0,
          ...providerTimeouts,
        ),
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

  #mergeProviderOptions(
    inputOptions: Readonly<Record<string, Record<string, unknown>>> | undefined,
  ): Record<string, ProviderConfigEntry> {
    return mergeProviderOptions(
      this.#options.defaultProviderOptions,
      inputOptions,
    );
  }

  #profiles(names: readonly ExecutionProfile[]) {
    return names.map((name) => {
      const preset = executionProfiles[name];
      return {
        ...preset,
        name,
        providers: Math.min(preset.providers, this.hostBounds.maxProviders),
        totalRequestBudget: Math.min(
          preset.totalRequestBudget,
          this.hostBounds.maxTotalRequestBudget,
        ),
        retries: Math.min(preset.retries, this.hostBounds.maxRetries),
        maxResults: Math.min(preset.maxResults, this.hostBounds.maxResults),
      };
    });
  }

  async #profile(
    input: AgentSearchInput,
    context?: AgentCallContext,
    checkGateway = true,
    operation?: OperationContext,
  ) {
    if (!input.profile) {
      if (!input.providers?.length)
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: "Select providers or a named execution profile.",
        });
      return { ...input, providers: input.providers };
    }
    if (
      !checkGateway &&
      this.executionMode === "gateway" &&
      !context?.gatewayCapabilities
    )
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Profile authorization requires Gateway capabilities.",
      });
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
    const names =
      this.executionMode === "gateway"
        ? (catalog.allowedProfiles ?? [])
        : executionProfileSchema.options;
    const preset = this.#profiles(names).find((p) => p.name === input.profile);
    if (!preset)
      throw new AgentRuntimeError({
        code: "AUTHORIZATION_FAILED",
        message: "Execution profile is unavailable for this principal.",
      });
    const eligibility = resolveProviderEligibility({
      mode: this.executionMode,
      catalog: catalog.providers,
      mergedOptions: this.#mergeProviderOptions(input.providerOptions),
      directEnv: this.#options.directEnv,
      maxPageSize: this.hostBounds.maxProviderPageSize,
    });
    const automatic = selectAutomaticProviders(eligibility, preset.providers);
    const providers = input.providers ?? automatic;
    const knownIds = new Set(eligibility.map((entry) => entry.id));
    if (
      !providers.length ||
      providers.length > preset.providers ||
      providers.some((id) => !knownIds.has(id))
    )
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Provider selection exceeds available profile coverage.",
      });
    const execution = {
      totalRequestBudget: preset.totalRequestBudget,
      maxResults: preset.maxResults,
      retries: preset.retries,
      ...input.execution,
    };
    if (
      execution.totalRequestBudget > preset.totalRequestBudget ||
      execution.maxResults > preset.maxResults ||
      execution.retries > preset.retries
    )
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: "Requested execution exceeds the selected profile.",
      });
    const providerOptions = { ...input.providerOptions };
    if (input.profile === "deep") {
      for (const id of providers)
        if (id === "exa" || id === "firecrawl")
          providerOptions[id] = {
            scopeStrategy: "per-scope",
            ...this.#options.defaultProviderOptions?.[id],
            ...providerOptions[id],
          };
    }
    return {
      ...input,
      providers,
      execution,
      providerOptions,
      response: { projection: preset.projection, ...input.response },
    };
  }

  getCapabilities(context?: AgentCallContext): AgentCapabilitiesResult {
    const availableExecutionModes: ExecutionMode[] = this.#options
      .availableExecutionModes
      ? [...this.#options.availableExecutionModes]
      : [this.executionMode];

    const authentication: AgentRuntimeAuthMetadata = this.#options
      .authMetadata ?? {
      oauthSupported: false,
      oauthExtensionBoundary:
        this.executionMode === "gateway"
          ? "The runtime uses a Bearer token from its environment to authenticate with the Gateway."
          : `Local ${this.executionMode} mode requires no MCP authentication.`,
      required: this.executionMode === "gateway",
      scheme: this.executionMode === "gateway" ? "bearer-token" : "none",
      credentialSource:
        this.executionMode === "gateway" ? "runtime-environment" : "none",
    };

    const gatewayCaps = context?.gatewayCapabilities;
    const effectiveMaxPageSize = gatewayCaps
      ? Math.min(
          this.hostBounds.maxProviderPageSize,
          gatewayCaps.limits.maxPageSize,
        )
      : this.hostBounds.maxProviderPageSize;
    const effectiveMaxTimeoutMs = gatewayCaps
      ? Math.min(this.hostBounds.maxTimeoutMs, gatewayCaps.limits.maxTimeoutMs)
      : this.hostBounds.maxTimeoutMs;
    const effectiveProviderMaxTimeouts =
      this.#resolveEffectiveProviderMaxTimeouts(gatewayCaps);
    const llmCap = gatewayCaps?.providers.find(
      (p) => p.id === "openai-compatible",
    );
    const effectiveQueryExpansion =
      this.hostBounds.allowLlmExpansion &&
      (this.executionMode !== "gateway" ||
        !gatewayCaps ||
        Boolean(
          llmCap && llmCap.available && llmCap.operations.includes("expand"),
        ));

    return {
      schemaVersion: AGENT_SCHEMA_VERSION,
      porosVersion: this.version,
      supportedSearchSchemaVersions: [1],
      profiles: this.#profiles(
        this.executionMode === "gateway"
          ? (gatewayCaps?.allowedProfiles ?? [])
          : executionProfileSchema.options,
      ),
      executionMode: this.executionMode,
      availableExecutionModes,
      responseProjections: [...responseProjectionSchema.options],
      recommendedResponseByteBudgets: [...RECOMMENDED_RESPONSE_BYTE_BUDGETS],
      filters: {
        supportedKeys: [...upstreamFilterKeySchema.options],
        employmentTypes: [...employmentType.options],
        unknownPolicies: [...unknownPolicySchema.options],
      },
      preferences: {
        rankingModes: [...rankingModeSchema.options],
        rankingCriteria: [...rankingCriterionSchema.options],
      },
      limits: {
        core: {
          maxProviders: EXECUTION_LIMITS.maxProviders,
          maxConcurrency: EXECUTION_LIMITS.maxConcurrency,
          maxResults: EXECUTION_LIMITS.maxResults,
          maxCandidates: EXECUTION_LIMITS.maxCandidates,
          maxPageSize: EXECUTION_LIMITS.maxPageSize,
          maxRequestBudget: EXECUTION_LIMITS.maxRequestBudget,
          maxTotalRequestBudget: EXECUTION_LIMITS.maxTotalRequestBudget,
          maxPlannedUnitsPerProvider:
            EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
          maxTotalPlannedUnits: EXECUTION_LIMITS.maxTotalPlannedUnits,
          maxRetries: EXECUTION_LIMITS.maxRetries,
          maxTimeoutMs: EXECUTION_LIMITS.maxTimeoutMs,
          maxProviderTimeoutMs: EXECUTION_LIMITS.maxTimeoutMs,
          maxDeadlineMs: EXECUTION_LIMITS.maxDeadlineMs,
        },
        hostBounds: {
          maxProviders: this.hostBounds.maxProviders,
          maxConcurrency: this.hostBounds.maxConcurrency,
          maxResults: this.hostBounds.maxResults,
          maxCandidates: this.hostBounds.maxCandidates,
          maxProviderPageSize: effectiveMaxPageSize,
          maxRequestBudget: this.hostBounds.maxRequestBudget,
          maxTotalRequestBudget: this.hostBounds.maxTotalRequestBudget,
          maxRetries: this.hostBounds.maxRetries,
          maxTimeoutMs: effectiveMaxTimeoutMs,
          maxProviderTimeoutMs: this.hostBounds.maxProviderTimeoutMs,
          ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
            ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
            : {}),
          maxDeadlineMs: this.hostBounds.maxDeadlineMs,
          maxRequestBytes: this.hostBounds.maxRequestBytes,
          maxResponseBytes: this.hostBounds.maxResponseBytes,
        },
      },
      tools: [
        {
          name: "poros_search",
          readOnly: true,
          consumesUpstreamCredits: true,
          description:
            "Execute a bounded, deterministic multi-provider job search via Poros Core.",
        },
        {
          name: "poros_list_providers",
          readOnly: true,
          consumesUpstreamCredits: false,
          description:
            "List supported, authorized, configured, and blocked search providers without live upstream requests.",
        },
        {
          name: "poros_validate_request",
          readOnly: true,
          consumesUpstreamCredits: false,
          description:
            "Validate a search request, provider options, execution limits, and scope-to-budget fit without spending credits.",
        },
        {
          name: "poros_get_capabilities",
          readOnly: true,
          consumesUpstreamCredits: false,
          description:
            "Return Poros version, supported schemas, filters, ranking preferences, execution limits, and auth requirements.",
        },
      ],
      optionalFeatures: {
        queryExpansion: effectiveQueryExpansion,
        scopeAwareDiscovery: true,
        webDiscoveryScopes: [...webSearchScopeSchema.options],
        fixtureMode: availableExecutionModes.includes("fixture"),
        publicationVerification: this.hostBounds.allowPublicationVerification,
      },
      authentication,
    };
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

        const effectiveMaxTimeoutMs = Math.min(
          this.hostBounds.maxTimeoutMs,
          capabilities.limits.maxTimeoutMs,
        );
        const effectiveProviderMaxTimeouts =
          this.#resolveEffectiveProviderMaxTimeouts(capabilities);
        const capMap = new Map(capabilities.providers.map((p) => [p.id, p]));
        const providers: ProviderStatusEntry[] = [];

        for (const descriptor of builtInProviders) {
          const cap = capMap.get(descriptor.id);
          const hasDefaultConfig = Boolean(
            this.#options.defaultProviderOptions?.[descriptor.id],
          );
          const effectiveCapabilities =
            cap?.capabilities ?? descriptor.capabilities;
          const filterModes = describeProviderFilterCapabilities(
            effectiveCapabilities,
          );
          const providerTimeoutMs = effectiveProviderMaxTimeouts[descriptor.id];

          if (!cap || !cap.operations.includes("search")) {
            const isFixture = descriptor.fixture ?? false;
            providers.push({
              id: descriptor.id,
              category: descriptor.category,
              status: "unauthorized",
              reasonCode: "principal-unauthorized",
              supported: true,
              authorized: false,
              configured: hasDefaultConfig,
              available: false,
              requiresConfig: descriptor.requiresConfig,
              fixture: isFixture,
              operations: cap ? [...cap.operations] : [],
              capabilities: effectiveCapabilities,
              filterModes,
              reason: isFixture
                ? "Testing-only fixture provider; intentionally disabled and unauthorized for production Gateway principals."
                : "Not authorized to search for the current principal on this Gateway.",
            });
            continue;
          }

          const requiresAdditionalConfig =
            cap.requiresConfig && !hasDefaultConfig;
          const status: ProviderStatusEntry["status"] = !cap.available
            ? "disabled"
            : requiresAdditionalConfig
              ? "requires-config"
              : "available";
          const reasonCode: ProviderReasonCode = !cap.available
            ? "disabled-in-environment"
            : requiresAdditionalConfig
              ? "requires-config"
              : "ready";

          providers.push({
            id: descriptor.id,
            category: cap.category,
            status,
            reasonCode,
            supported: true,
            authorized: true,
            configured: !cap.requiresConfig || hasDefaultConfig,
            available: cap.available,
            requiresConfig: cap.requiresConfig,
            fixture: cap.fixture,
            operations: [...cap.operations],
            capabilities: effectiveCapabilities,
            filterModes,
            ...(providerTimeoutMs !== undefined
              ? { maxTimeoutMs: providerTimeoutMs }
              : {}),
            quotaUnits: cap.quotaUnits,
            ...(cap.unavailableReason
              ? { reason: redactSecretText(cap.unavailableReason, secrets) }
              : requiresAdditionalConfig
                ? {
                    reason: `Provide providerOptions.${descriptor.id} (e.g., public board tokens) per request.`,
                  }
                : {}),
          });
        }

        // Optional Gateway LLM expander capability (only expose authorized status without leaking server URLs/secrets)
        const llmCap = capMap.get("openai-compatible");
        if (llmCap) {
          const canExpand = llmCap.operations.includes("expand");
          providers.push({
            id: llmCap.id,
            category: llmCap.category,
            status: !canExpand
              ? "unauthorized"
              : llmCap.available
                ? "available"
                : "disabled",
            reasonCode: !canExpand
              ? "principal-unauthorized"
              : llmCap.available
                ? "ready"
                : "disabled-in-environment",
            supported: true,
            authorized: canExpand,
            configured: canExpand && llmCap.available,
            available: canExpand && llmCap.available,
            requiresConfig: false,
            fixture: false,
            operations: [...llmCap.operations],
            quotaUnits: llmCap.quotaUnits,
            ...(llmCap.allowedModels
              ? { allowedModels: [...llmCap.allowedModels] }
              : {}),
            ...(llmCap.unavailableReason
              ? { reason: redactSecretText(llmCap.unavailableReason, secrets) }
              : {}),
          });
        }

        if (includeUnsupported) {
          for (const blocked of BLOCKED_PROVIDERS) {
            providers.push({
              id: blocked.id,
              category: blocked.category,
              status: "blocked",
              reasonCode: "blocked",
              supported: false,
              authorized: false,
              configured: false,
              available: false,
              requiresConfig: false,
              fixture: false,
              operations: [],
              reason: blocked.reason,
            });
          }
        }

        return listProvidersResultSchema.parse({
          schemaVersion: AGENT_SCHEMA_VERSION,
          executionMode: "gateway",
          principalId: capabilities.principalId,
          allowedProfiles: capabilities.allowedProfiles ?? [],
          summary: buildListProvidersSummary(providers),
          providers,
          limits: {
            maxProviders: this.hostBounds.maxProviders,
            maxPageSize: Math.min(
              this.hostBounds.maxProviderPageSize,
              capabilities.limits.maxPageSize,
            ),
            maxTimeoutMs: effectiveMaxTimeoutMs,
            ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
              ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
              : {}),
            maxRequestBudget: this.hostBounds.maxRequestBudget,
            maxTotalRequestBudget: this.hostBounds.maxTotalRequestBudget,
          },
        });
      } finally {
        ownedOperation?.dispose();
      }
    }

    if (this.executionMode === "fixture") {
      const providers: ProviderStatusEntry[] = builtInProviders.map(
        (descriptor) => {
          const isMock = descriptor.id === "mock";
          return {
            id: descriptor.id,
            category: descriptor.category,
            status: isMock ? "available" : "disabled",
            reasonCode: isMock ? "ready" : "disabled-in-environment",
            supported: true,
            authorized: isMock,
            configured: isMock,
            available: isMock,
            requiresConfig: descriptor.requiresConfig,
            fixture: descriptor.fixture ?? false,
            operations: isMock ? ["search"] : [],
            capabilities: descriptor.capabilities,
            filterModes: describeProviderFilterCapabilities(
              descriptor.capabilities,
            ),
            ...(isMock
              ? {}
              : {
                  reason:
                    "Disabled in offline fixture mode (only 'mock' is enabled).",
                }),
          };
        },
      );
      if (includeUnsupported) {
        for (const blocked of BLOCKED_PROVIDERS) {
          providers.push({
            id: blocked.id,
            category: blocked.category,
            status: "blocked",
            reasonCode: "blocked",
            supported: false,
            authorized: false,
            configured: false,
            available: false,
            requiresConfig: false,
            fixture: false,
            operations: [],
            reason: blocked.reason,
          });
        }
      }
      return listProvidersResultSchema.parse({
        schemaVersion: AGENT_SCHEMA_VERSION,
        executionMode: "fixture",
        summary: buildListProvidersSummary(providers),
        providers,
        limits: {
          maxProviders: this.hostBounds.maxProviders,
          maxPageSize: this.hostBounds.maxProviderPageSize,
          maxTimeoutMs: this.hostBounds.maxTimeoutMs,
          maxRequestBudget: this.hostBounds.maxRequestBudget,
          maxTotalRequestBudget: this.hostBounds.maxTotalRequestBudget,
        },
      });
    }

    // Explicit Direct mode
    const env = this.#options.directEnv ?? {};
    const effectiveProviderMaxTimeouts =
      this.#resolveEffectiveProviderMaxTimeouts();
    const providers: ProviderStatusEntry[] = builtInProviders.map(
      (descriptor) => {
        const defaultOpts =
          this.#options.defaultProviderOptions?.[descriptor.id];
        const sandboxNoKey =
          descriptor.id === "jobspipe" && defaultOpts?.sandbox === true;
        const needsCredentials =
          descriptor.credentialEnvVars.length > 0 && !sandboxNoKey;
        const hasCredentials =
          !needsCredentials ||
          descriptor.credentialEnvVars.some((name) => Boolean(env[name]));
        const hasConfig = !descriptor.requiresConfig || Boolean(defaultOpts);
        const available = hasConfig && hasCredentials;
        const status: ProviderStatusEntry["status"] = available
          ? "available"
          : "requires-config";
        const reasonCode: ProviderReasonCode = available
          ? "ready"
          : !hasConfig
            ? "requires-config"
            : "missing-credentials";
        const reason = sanitizeDirectReason(
          descriptor.id,
          !hasConfig,
          hasCredentials,
        );
        const providerTimeoutMs = effectiveProviderMaxTimeouts[descriptor.id];
        return {
          id: descriptor.id,
          category: descriptor.category,
          status,
          reasonCode,
          supported: true,
          authorized: true,
          configured: hasConfig && hasCredentials,
          available,
          requiresConfig: descriptor.requiresConfig,
          fixture: descriptor.fixture ?? false,
          operations: ["search"],
          capabilities: descriptor.capabilities,
          filterModes: describeProviderFilterCapabilities(
            descriptor.capabilities,
          ),
          ...(providerTimeoutMs !== undefined
            ? { maxTimeoutMs: providerTimeoutMs }
            : {}),
          ...(reason ? { reason } : {}),
        };
      },
    );

    if (includeUnsupported) {
      for (const blocked of BLOCKED_PROVIDERS) {
        providers.push({
          id: blocked.id,
          category: blocked.category,
          status: "blocked",
          reasonCode: "blocked",
          supported: false,
          authorized: false,
          configured: false,
          available: false,
          requiresConfig: false,
          fixture: false,
          operations: [],
          reason: blocked.reason,
        });
      }
    }

    return listProvidersResultSchema.parse({
      schemaVersion: AGENT_SCHEMA_VERSION,
      executionMode: "direct",
      summary: buildListProvidersSummary(providers),
      providers,
      limits: {
        maxProviders: this.hostBounds.maxProviders,
        maxPageSize: this.hostBounds.maxProviderPageSize,
        maxTimeoutMs: this.hostBounds.maxTimeoutMs,
        ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
          ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
          : {}),
        maxRequestBudget: this.hostBounds.maxRequestBudget,
        maxTotalRequestBudget: this.hostBounds.maxTotalRequestBudget,
      },
    });
  }

  async validateRequest(
    rawInput: unknown,
    context?: AgentCallContext,
  ): Promise<ValidateRequestResult> {
    const issues: ValidationIssue[] = [];
    const secrets = this.getRedactSecrets(context);

    // Guard against oversized validation payloads.
    try {
      const byteLength = new TextEncoder().encode(
        JSON.stringify(rawInput ?? {}),
      ).byteLength;
      if (byteLength > MAX_VALIDATION_INPUT_BYTES) {
        return validateRequestResultSchema.parse({
          schemaVersion: AGENT_SCHEMA_VERSION,
          valid: false,
          executionMode: this.executionMode,
          validationScope: {
            local: true,
            gateway: false,
            gatewaySkippedReason:
              "Local validation failed due to payload size.",
          },
          issues: [
            {
              severity: "error",
              scope: "local",
              code: "payload-too-large",
              message: `Validation payload exceeds maximum size (${MAX_VALIDATION_INPUT_BYTES} bytes).`,
            },
          ],
        });
      }
    } catch {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-schema",
        message: "Request input must be JSON-serializable.",
      });
    }

    const rawRecord =
      rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
    const checkGateway = rawRecord.checkGateway !== false;

    // Strip the validation-only control flag before checking against search input schema.
    const candidate: Record<string, unknown> = { ...rawRecord };
    delete candidate.checkGateway;

    // 1. Check forbidden top-level credential/endpoint override keys.
    const forbiddenTopLevel = findForbiddenTopLevelKeys(candidate);
    for (const key of forbiddenTopLevel) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "forbidden-input-field",
        path: key,
        message: `Field '${key}' is forbidden in search requests; supply credentials only through the runtime or transport auth boundary.`,
      });
    }

    // 2. Check forbidden keys nested inside providerOptions before Zod parsing.
    if (
      candidate.providerOptions &&
      typeof candidate.providerOptions === "object" &&
      !Array.isArray(candidate.providerOptions)
    ) {
      for (const [providerId, opts] of Object.entries(
        candidate.providerOptions as Record<string, unknown>,
      )) {
        const forbidden = findForbiddenOptionKey(opts, [
          "providerOptions",
          providerId,
        ]);
        if (forbidden) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "forbidden-option-key",
            path: forbidden.path,
            provider: providerId,
            message: `Provider options for '${providerId}' contain a forbidden key or exceed nesting/size bounds.`,
          });
        }
      }
    }

    // 3. Validate candidate against strict Core-derived search input schema.
    const parsed = agentSearchInputSchema.safeParse(candidate);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const path = issue.path.map(String).join(".");
        issues.push({
          severity: "error",
          scope: "local",
          code: "invalid-schema",
          ...(path ? { path } : {}),
          message: redactSecretText(issue.message, secrets),
        });
      }
      return validateRequestResultSchema.parse({
        schemaVersion: AGENT_SCHEMA_VERSION,
        valid: false,
        executionMode: this.executionMode,
        validationScope: {
          local: true,
          gateway: false,
          gatewaySkippedReason:
            "Skipped Gateway validation because local schema validation failed.",
        },
        issues,
      });
    }

    const operation =
      this.executionMode === "gateway"
        ? this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
            cancelled: "Validation was cancelled.",
            timeout: "Validation exceeded configured lifecycle deadline.",
            unavailable: "Unable to reach Poros Gateway for validation.",
          })
        : undefined;
    try {
      let input;
      try {
        input = await this.#profile(
          parsed.data,
          context,
          checkGateway,
          operation,
        );
      } catch (error) {
        if (
          !(error instanceof AgentRuntimeError) ||
          ["REQUEST_CANCELLED", "REQUEST_TIMEOUT"].includes(error.code)
        )
          throw error;
        return validateRequestResultSchema.parse({
          schemaVersion: AGENT_SCHEMA_VERSION,
          valid: false,
          executionMode: this.executionMode,
          validationScope: { local: true, gateway: false },
          issues: [
            {
              severity: "error",
              scope: "local",
              path: "profile",
              code: error.code.toLowerCase(),
              message: error.message,
            },
          ],
        });
      }
      const uniqueProviders = [...new Set(input.providers)];

      // 4. Provider count against host bounds.
      if (uniqueProviders.length > this.hostBounds.maxProviders) {
        issues.push({
          severity: "error",
          scope: "local",
          code: "limit-exceeded",
          path: "providers",
          message: `Selected provider count (${uniqueProviders.length}) exceeds host limit (${this.hostBounds.maxProviders}).`,
        });
      }

      // 5. Execution policy bounds and conflicts.
      const { issues: policyIssues, boundedPolicy } =
        validatePolicyAgainstBounds(input.execution, this.hostBounds);
      issues.push(...policyIssues);

      // Check providerBudgets referencing unknown or unselected providers.
      for (const budgetProvider of Object.keys(
        input.execution?.providerBudgets ?? {},
      )) {
        if (!findBuiltInProvider(budgetProvider)) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "invalid-provider",
            path: `execution.providerBudgets.${budgetProvider}`,
            provider: budgetProvider,
            message: `Unknown provider '${budgetProvider}' in execution.providerBudgets.`,
          });
        } else if (!uniqueProviders.includes(budgetProvider)) {
          issues.push({
            severity: "warning",
            scope: "local",
            code: "budget-conflict",
            path: `execution.providerBudgets.${budgetProvider}`,
            provider: budgetProvider,
            message: `execution.providerBudgets specifies '${budgetProvider}', which is not in the selected providers list.`,
          });
        }
      }

      // Check providerTimeouts referencing unknown or unselected providers.
      for (const timeoutProvider of Object.keys(
        input.execution?.providerTimeouts ?? {},
      )) {
        if (!findBuiltInProvider(timeoutProvider)) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "invalid-provider",
            path: `execution.providerTimeouts.${timeoutProvider}`,
            provider: timeoutProvider,
            message: `Unknown provider '${timeoutProvider}' in execution.providerTimeouts.`,
          });
        } else if (!uniqueProviders.includes(timeoutProvider)) {
          issues.push({
            severity: "warning",
            scope: "local",
            code: "budget-conflict",
            path: `execution.providerTimeouts.${timeoutProvider}`,
            provider: timeoutProvider,
            message: `execution.providerTimeouts specifies '${timeoutProvider}', which is not in the selected providers list.`,
          });
        }
      }

      // Check response byte budget against host ceiling.
      if (
        input.response?.maxResponseBytes !== undefined &&
        input.response.maxResponseBytes > this.hostBounds.maxResponseBytes
      ) {
        issues.push({
          severity: "error",
          scope: "local",
          code: "limit-exceeded",
          path: "response.maxResponseBytes",
          message: `response.maxResponseBytes (${input.response.maxResponseBytes}) exceeds host limit (${this.hostBounds.maxResponseBytes}).`,
        });
      }

      // Check publication verification options against host policy.
      if (input.verification?.enabled) {
        if (!this.hostBounds.allowPublicationVerification) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "unsupported-feature",
            path: "verification",
            message:
              "Public-page publication verification is disabled by host policy.",
          });
        } else if (
          input.verification.maxRequests !== undefined &&
          input.verification.maxRequests >
            this.hostBounds.maxVerificationRequests
        ) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "limit-exceeded",
            path: "verification.maxRequests",
            message: `verification.maxRequests (${input.verification.maxRequests}) exceeds host limit (${this.hostBounds.maxVerificationRequests}).`,
          });
        }
      }

      // Check providerOptions referencing unknown or unselected providers.
      for (const optionProvider of Object.keys(input.providerOptions ?? {})) {
        if (!findBuiltInProvider(optionProvider)) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "invalid-provider",
            path: `providerOptions.${optionProvider}`,
            provider: optionProvider,
            message: `Unknown provider '${optionProvider}' in providerOptions.`,
          });
        } else if (!uniqueProviders.includes(optionProvider)) {
          issues.push({
            severity: "warning",
            scope: "local",
            code: "unused-provider-options",
            path: `providerOptions.${optionProvider}`,
            provider: optionProvider,
            message: `providerOptions contains settings for '${optionProvider}', which is not in the selected providers list.`,
          });
        }
      }

      // 6. LLM expansion check.
      if (input.llm) {
        if (!this.hostBounds.allowLlmExpansion) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "unsupported-feature",
            path: "llm",
            message: "Query expansion (llm) is disabled by host policy.",
          });
        } else if (
          this.executionMode === "gateway" &&
          input.llm.provider !== "openai-compatible"
        ) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "unsupported-option",
            path: "llm.provider",
            message:
              "Gateway mode only supports llm.provider = 'openai-compatible' when authorized.",
          });
        } else if (
          this.executionMode === "fixture" &&
          input.llm.provider !== "mock"
        ) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "unsupported-option",
            path: "llm.provider",
            message:
              "Offline fixture mode only supports llm.provider = 'mock'.",
          });
        }
      }

      // 7. Provider-level validation, option validation, scope planning, and filter pushdown analysis.
      const mergedOptions = this.#mergeProviderOptions(input.providerOptions);
      const providerPlans: ProviderPlanValidation[] = [];
      let totalPlannedUnits = 0;

      for (const providerId of uniqueProviders) {
        const blocked = findBlockedProvider(providerId);
        if (blocked) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "blocked-provider",
            path: "providers",
            provider: providerId,
            message: blocked.reason,
          });
          continue;
        }

        const descriptor = findBuiltInProvider(providerId);
        if (!descriptor) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "invalid-provider",
            path: "providers",
            provider: providerId,
            message: `Unknown provider '${providerId}'.`,
          });
          continue;
        }

        if (this.executionMode === "fixture" && providerId !== "mock") {
          issues.push({
            severity: "error",
            scope: "local",
            code: "provider-unavailable",
            path: "providers",
            provider: providerId,
            message: `Provider '${providerId}' is disabled in offline fixture mode (use 'mock').`,
          });
          continue;
        }

        const providerOpts = mergedOptions[providerId]?.options;
        const ceilingIssues = validateHostedProviderOptionCeilings(
          providerId,
          providerOpts,
          this.hostBounds.maxProviderPageSize,
        );
        issues.push(...ceilingIssues);
        if (ceilingIssues.some((i) => i.severity === "error")) {
          continue;
        }

        let adapter;
        try {
          adapter = createPlannerAdapter(providerId, providerOpts);
        } catch (error) {
          issues.push({
            severity: "error",
            scope: "local",
            code: "invalid-provider-options",
            path: `providerOptions.${providerId}`,
            provider: providerId,
            message:
              error instanceof Error
                ? redactSecretText(error.message, secrets)
                : `Invalid options for '${providerId}'.`,
          });
          continue;
        }

        const pushdown = planFilterPushdown(
          input.filters ?? {},
          adapter.capabilities,
        );

        let plannedUnits = 1;
        let strategy: string | undefined;
        let configuredScopes: string[] | undefined;

        if (adapter.planExecution) {
          try {
            const plan = validateProviderExecutionPlan(
              adapter.planExecution({
                queries: [{ text: input.query, filters: pushdown.upstream }],
                maxUnits: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
              }),
              EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
            );
            plannedUnits = plan.units.length;
            strategy = plan.strategy;
            configuredScopes = plan.groups ? [...plan.groups] : undefined;
          } catch (error) {
            issues.push({
              severity: "error",
              scope: "local",
              code: "invalid-execution-plan",
              provider: providerId,
              message:
                error instanceof Error
                  ? error.message
                  : `Failed to plan execution for '${providerId}'.`,
            });
            continue;
          }
        }

        const effectiveBudget = Object.hasOwn(
          boundedPolicy.providerBudgets,
          providerId,
        )
          ? boundedPolicy.providerBudgets[providerId]!
          : boundedPolicy.requestBudget;
        const budgetSufficient = effectiveBudget >= plannedUnits;

        if (!budgetSufficient) {
          issues.push({
            severity: "warning",
            scope: "local",
            code: "scope-budget-shortfall",
            path: `execution.providerBudgets.${providerId}`,
            provider: providerId,
            message: `Provider '${providerId}' planned ${plannedUnits} execution units${configuredScopes ? ` across scopes [${configuredScopes.join(", ")}]` : ""}, but effective request budget is ${effectiveBudget}. Remaining units will be skipped with stopReason='budget'.`,
          });
        } else if (input.llm && plannedUnits * 3 > effectiveBudget) {
          issues.push({
            severity: "warning",
            scope: "local",
            code: "expansion-budget-shortfall",
            path: `execution.providerBudgets.${providerId}`,
            provider: providerId,
            message: `Query expansion can add up to 2 variants (up to ${plannedUnits * 3} units for '${providerId}'), exceeding effective request budget (${effectiveBudget}). Expanded variants beyond budget will be skipped with stopReason='budget'.`,
          });
        }

        totalPlannedUnits += plannedUnits;
        providerPlans.push({
          id: providerId,
          ...(strategy ? { strategy } : {}),
          ...(configuredScopes ? { configuredScopes } : {}),
          plannedUnits,
          effectiveBudget,
          budgetSufficient,
          upstreamFilters: Object.keys(
            pushdown.upstream,
          ) as ProviderPlanValidation["upstreamFilters"],
          localOnlyFilters: pushdown.localOnly,
          unsupportedLocalOnlyFilters: pushdown.unsupportedLocalOnly,
          withheldForRecallFilters: pushdown.withheldForRecall,
          filterModes: pushdown.filterModes,
        });
      }

      const effectiveTotalBudget = boundedPolicy.totalRequestBudget;
      const totalBudgetSufficient =
        effectiveTotalBudget === undefined ||
        effectiveTotalBudget >= totalPlannedUnits;

      if (!totalBudgetSufficient && effectiveTotalBudget !== undefined) {
        issues.push({
          severity: "warning",
          scope: "local",
          code: "budget-conflict",
          path: "execution.totalRequestBudget",
          message: `Total planned units (${totalPlannedUnits}) exceed effective totalRequestBudget (${effectiveTotalBudget}). Some providers or scopes will be skipped.`,
        });
      } else if (
        input.llm &&
        effectiveTotalBudget !== undefined &&
        totalPlannedUnits * 3 > effectiveTotalBudget
      ) {
        issues.push({
          severity: "warning",
          scope: "local",
          code: "expansion-budget-shortfall",
          path: "execution.totalRequestBudget",
          message: `Query expansion can multiply total planned units up to ${totalPlannedUnits * 3}, exceeding effective totalRequestBudget (${effectiveTotalBudget}).`,
        });
      }

      // 8. Optional read-only Gateway capability validation (zero upstream credits).
      let gatewayValidated = false;
      let gatewaySkippedReason: string | undefined;
      let effectiveProviderPageSize = boundedPolicy.providerPageSize;
      let effectiveTimeoutMs = boundedPolicy.timeoutMs;
      let validatedGatewayCaps: CapabilitiesResponse | undefined;
      let gatewayCompatibility:
        | {
            compatible: boolean;
            clientMinContractVersion: string;
            serverContractVersion: string;
            reason?: string;
          }
        | undefined;

      if (this.executionMode !== "gateway") {
        gatewaySkippedReason = `Running in ${this.executionMode} mode; Gateway capability validation does not apply.`;
      } else if (!checkGateway) {
        gatewaySkippedReason =
          "Gateway validation disabled by checkGateway=false.";
        issues.push({
          severity: "warning",
          scope: "gateway",
          code: "gateway-validation-skipped",
          message:
            "Gateway authorization and limits were not checked because checkGateway=false; request is only locally validated.",
        });
      } else {
        const lifecycle =
          operation?.lifecycle ??
          createRequestLifecycle({
            signal: context?.signal,
            deadlineAtMs: context?.deadlineAtMs,
            deadlineMs: this.hostBounds.maxDeadlineMs,
            now: () => this.#nowMs(),
          });
        try {
          const capabilities =
            operation?.peekCapabilities() ??
            context?.gatewayCapabilities ??
            (await operation?.getCapabilities());
          if (!capabilities) {
            throw new AgentRuntimeError({
              code: "GATEWAY_UNAVAILABLE",
              message: "Unable to reach Poros Gateway for validation.",
              retryable: true,
            });
          }
          gatewayValidated = true;
          validatedGatewayCaps = capabilities;
          const compatibility = isGatewayContractCompatible({
            clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
            serverContractVersion: capabilities.contractVersion,
          });
          gatewayCompatibility = {
            compatible: compatibility.compatible,
            clientMinContractVersion: compatibility.clientMinContractVersion,
            serverContractVersion: compatibility.serverContractVersion,
            ...(compatibility.reason ? { reason: compatibility.reason } : {}),
          };
          if (!compatibility.compatible) {
            issues.push({
              severity: "error",
              scope: "gateway",
              code: "protocol-incompatible",
              message:
                compatibility.reason ??
                "Poros client is incompatible with the Gateway contract version.",
            });
          }
          const capMap = new Map(capabilities.providers.map((p) => [p.id, p]));

          for (const providerId of uniqueProviders) {
            if (
              findBlockedProvider(providerId) ||
              !findBuiltInProvider(providerId)
            ) {
              continue;
            }
            const cap = capMap.get(providerId);
            if (!cap || !cap.operations.includes("search")) {
              issues.push({
                severity: "error",
                scope: "gateway",
                code: "provider-unauthorized",
                path: "providers",
                provider: providerId,
                message: `Principal '${capabilities.principalId}' is not authorized to search provider '${providerId}' on this Gateway.`,
              });
            } else if (!cap.available) {
              issues.push({
                severity: "error",
                scope: "gateway",
                code: "provider-unavailable",
                path: "providers",
                provider: providerId,
                message:
                  cap.unavailableReason ??
                  `Provider '${providerId}' is unavailable in this Gateway environment.`,
              });
            }
          }

          if (
            input.execution?.providerPageSize !== undefined &&
            input.execution.providerPageSize > capabilities.limits.maxPageSize
          ) {
            issues.push({
              severity: "error",
              scope: "gateway",
              code: "limit-exceeded",
              path: "execution.providerPageSize",
              message: `providerPageSize (${input.execution.providerPageSize}) exceeds Gateway limit (${capabilities.limits.maxPageSize}).`,
            });
          }
          if (effectiveProviderPageSize !== undefined) {
            effectiveProviderPageSize = Math.min(
              effectiveProviderPageSize,
              capabilities.limits.maxPageSize,
            );
          }

          // Re-check provider option page-size ceilings when Gateway maxPageSize is tighter than hostBounds.
          if (
            capabilities.limits.maxPageSize <
            this.hostBounds.maxProviderPageSize
          ) {
            for (const providerId of uniqueProviders) {
              if (
                findBlockedProvider(providerId) ||
                !findBuiltInProvider(providerId)
              ) {
                continue;
              }
              const gatewayCeilings = validateHostedProviderOptionCeilings(
                providerId,
                mergedOptions[providerId]?.options,
                capabilities.limits.maxPageSize,
              );
              for (const issue of gatewayCeilings) {
                const alreadyReported = issues.some(
                  (existing) =>
                    existing.path === issue.path &&
                    existing.code === issue.code,
                );
                if (!alreadyReported) {
                  issues.push({ ...issue, scope: "gateway" });
                }
              }
            }
          }

          if (
            input.execution?.timeoutMs !== undefined &&
            input.execution.timeoutMs > capabilities.limits.maxTimeoutMs
          ) {
            issues.push({
              severity: "error",
              scope: "gateway",
              code: "limit-exceeded",
              path: "execution.timeoutMs",
              message: `timeoutMs (${input.execution.timeoutMs}) exceeds Gateway limit (${capabilities.limits.maxTimeoutMs}).`,
            });
          }
          effectiveTimeoutMs = Math.min(
            effectiveTimeoutMs,
            capabilities.limits.maxTimeoutMs,
          );

          if (input.execution?.providerTimeouts) {
            for (const [providerId, timeoutMs] of Object.entries(
              input.execution.providerTimeouts,
            )) {
              const gwCeiling =
                capabilities.limits.providerMaxTimeoutMs?.[providerId] ??
                capabilities.limits.maxTimeoutMs;
              if (timeoutMs > gwCeiling) {
                issues.push({
                  severity: "error",
                  scope: "gateway",
                  code: "limit-exceeded",
                  path: `execution.providerTimeouts.${providerId}`,
                  provider: providerId,
                  message: `providerTimeouts.${providerId} (${timeoutMs} ms) exceeds Gateway limit (${gwCeiling} ms).`,
                });
              }
            }
          }

          if (input.llm && input.llm.provider === "openai-compatible") {
            const llmCap = capMap.get("openai-compatible");
            if (!llmCap || !llmCap.operations.includes("expand")) {
              issues.push({
                severity: "error",
                scope: "gateway",
                code: "llm-unauthorized",
                path: "llm",
                message:
                  "Principal is not authorized for Gateway query expansion.",
              });
            } else if (!llmCap.available) {
              issues.push({
                severity: "error",
                scope: "gateway",
                code: "llm-unavailable",
                path: "llm",
                message:
                  llmCap.unavailableReason ??
                  "Gateway query expansion is disabled.",
              });
            } else if (
              llmCap.allowedModels &&
              !llmCap.allowedModels.includes(input.llm.model)
            ) {
              issues.push({
                severity: "error",
                scope: "gateway",
                code: "llm-model-not-allowed",
                path: "llm.model",
                message: `Model '${input.llm.model}' is not in the Gateway allowedModels list.`,
              });
            }
          }
        } catch (error) {
          if (lifecycle.isCallerCancelled()) {
            throw new AgentRuntimeError({
              code: "REQUEST_CANCELLED",
              message: "Validation was cancelled.",
              status: 408,
            });
          }
          if (lifecycle.isTimedOut() || isTimeoutError(error, lifecycle)) {
            throw new AgentRuntimeError({
              code: "REQUEST_TIMEOUT",
              message: "Validation exceeded configured lifecycle deadline.",
              status: 504,
            });
          }
          if (isAbortError(error, context?.signal)) {
            throw new AgentRuntimeError({
              code: "REQUEST_CANCELLED",
              message: "Validation was cancelled.",
              status: 408,
            });
          }
          const mapped =
            error instanceof AgentRuntimeError
              ? error
              : error instanceof GatewayClientError
                ? mapGatewayClientError(error, secrets)
                : new AgentRuntimeError({
                    code: "GATEWAY_UNAVAILABLE",
                    message: "Unable to reach Poros Gateway for validation.",
                  });
          gatewaySkippedReason = mapped.message;
          issues.push({
            severity: "error",
            scope: "gateway",
            code: mapped.code.toLowerCase().replace(/_/g, "-"),
            message: mapped.message,
          });
        } finally {
          if (!operation) lifecycle.dispose();
        }
      }

      const effectiveValidationBounds =
        this.#resolveEffectiveBounds(validatedGatewayCaps);
      const effectiveProviderTimeouts = this.#resolveDefaultProviderTimeouts(
        uniqueProviders,
        input.execution,
        { ...boundedPolicy, timeoutMs: effectiveTimeoutMs },
        effectiveValidationBounds,
      );
      const effectiveMaxResponseBytes =
        input.response?.maxResponseBytes !== undefined
          ? Math.min(
              input.response.maxResponseBytes,
              this.hostBounds.maxResponseBytes,
            )
          : undefined;

      const hasError = issues.some((issue) => issue.severity === "error");

      return validateRequestResultSchema.parse({
        schemaVersion: AGENT_SCHEMA_VERSION,
        valid: !hasError,
        executionMode: this.executionMode,
        validationScope: {
          local: true,
          gateway: gatewayValidated,
          ...(gatewaySkippedReason ? { gatewaySkippedReason } : {}),
        },
        issues,
        planSummary: {
          providers: providerPlans,
          totalPlannedUnits,
          ...(effectiveTotalBudget !== undefined
            ? { effectiveTotalBudget }
            : {}),
          totalBudgetSufficient,
        },
        effectiveLimits: {
          concurrency: boundedPolicy.concurrency,
          maxResults: boundedPolicy.maxResults,
          ...(boundedPolicy.maxCandidates !== undefined
            ? { maxCandidates: boundedPolicy.maxCandidates }
            : {}),
          ...(effectiveProviderPageSize !== undefined
            ? { providerPageSize: effectiveProviderPageSize }
            : {}),
          requestBudget: boundedPolicy.requestBudget,
          ...(boundedPolicy.totalRequestBudget !== undefined
            ? { totalRequestBudget: boundedPolicy.totalRequestBudget }
            : {}),
          retries: boundedPolicy.retries,
          timeoutMs: effectiveTimeoutMs,
          ...(effectiveProviderTimeouts
            ? { providerTimeouts: effectiveProviderTimeouts }
            : {}),
          deadlineMs: boundedPolicy.deadlineMs,
          ...(effectiveMaxResponseBytes !== undefined
            ? { maxResponseBytes: effectiveMaxResponseBytes }
            : {}),
          ...(input.response?.projection
            ? { projection: input.response.projection }
            : {}),
        },
        ...(gatewayCompatibility ? { gatewayCompatibility } : {}),
      });
    } finally {
      operation?.dispose();
    }
  }

  async search(
    rawInput: AgentSearchInput | unknown,
    context?: AgentCallContext,
  ): Promise<ProjectedSearchResult> {
    const secrets = this.getRedactSecrets(context);

    // 1. Reject forbidden top-level credential/endpoint override fields immediately.
    const forbiddenTopLevel = findForbiddenTopLevelKeys(rawInput);
    if (forbiddenTopLevel.length > 0) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Forbidden input field(s): ${forbiddenTopLevel.join(", ")}. Credentials and Gateway endpoints must never be passed in tool payloads.`,
      });
    }

    // 2. Validate against strict Core-derived search input schema.
    const parsed = agentSearchInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const path = first?.path.length ? `${first.path.join(".")}: ` : "";
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: redactSecretText(
          `Invalid search request (${path}${first?.message ?? "schema validation failed"}).`,
          secrets,
        ),
      });
    }

    const operation =
      this.executionMode === "gateway" && parsed.data.profile
        ? this.#createOperation(context, this.hostBounds.maxDeadlineMs, {
            cancelled: "Request was cancelled.",
            timeout: "Request exceeded configured lifecycle deadline.",
            unavailable: "Unable to query Poros Gateway capabilities.",
          })
        : undefined;
    let input;
    try {
      input = await this.#profile(parsed.data, context, true, operation);
    } catch (error) {
      operation?.dispose();
      throw error;
    }
    const discoveredCapabilities = operation?.peekCapabilities();
    operation?.dispose();
    const uniqueProviders = [...new Set(input.providers)];

    // 3. Enforce host provider count limit.
    if (uniqueProviders.length > this.hostBounds.maxProviders) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: `Selected provider count (${uniqueProviders.length}) exceeds host limit (${this.hostBounds.maxProviders}).`,
      });
    }

    // 4. Validate provider IDs (known, not blocked, allowed in current execution mode).
    for (const id of uniqueProviders) {
      const blocked = findBlockedProvider(id);
      if (blocked) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: blocked.reason,
        });
      }
      if (!findBuiltInProvider(id)) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: `Unknown provider '${id}'.`,
        });
      }
      if (this.executionMode === "fixture" && id !== "mock") {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: `Provider '${id}' is disabled in offline fixture mode (use 'mock').`,
        });
      }
    }

    // Validate provider keys in execution.providerBudgets, providerTimeouts, and providerOptions consistently with validateRequest.
    for (const budgetProvider of Object.keys(
      input.execution?.providerBudgets ?? {},
    )) {
      if (!findBuiltInProvider(budgetProvider)) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: `Unknown provider '${budgetProvider}' in execution.providerBudgets.`,
        });
      }
    }
    for (const timeoutProvider of Object.keys(
      input.execution?.providerTimeouts ?? {},
    )) {
      if (!findBuiltInProvider(timeoutProvider)) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: `Unknown provider '${timeoutProvider}' in execution.providerTimeouts.`,
        });
      }
    }
    for (const optionProvider of Object.keys(input.providerOptions ?? {})) {
      if (!findBuiltInProvider(optionProvider)) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: `Unknown provider '${optionProvider}' in providerOptions.`,
        });
      }
    }

    // Validate caller-requested response byte budget & publication verification limits.
    if (
      input.response?.maxResponseBytes !== undefined &&
      input.response.maxResponseBytes > this.hostBounds.maxResponseBytes
    ) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: `response.maxResponseBytes (${input.response.maxResponseBytes}) exceeds host limit (${this.hostBounds.maxResponseBytes}).`,
      });
    }
    if (input.verification?.enabled) {
      if (!this.hostBounds.allowPublicationVerification) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message:
            "Public-page publication verification is disabled by host policy.",
        });
      }
      if (
        input.verification.maxRequests !== undefined &&
        input.verification.maxRequests > this.hostBounds.maxVerificationRequests
      ) {
        throw new AgentRuntimeError({
          code: "LIMIT_EXCEEDED",
          message: `verification.maxRequests (${input.verification.maxRequests}) exceeds host limit (${this.hostBounds.maxVerificationRequests}).`,
        });
      }
    }

    // 5. Enforce host & known Gateway execution bounds (reject explicit caller overrides above bounds).
    const gatewayCaps =
      this.executionMode === "gateway"
        ? (discoveredCapabilities ?? context?.gatewayCapabilities)
        : undefined;
    const effectiveBounds = this.#resolveEffectiveBounds(gatewayCaps);

    const { issues: policyIssues, boundedPolicy } = validatePolicyAgainstBounds(
      input.execution,
      effectiveBounds,
    );
    const limitError = policyIssues.find((i) => i.severity === "error");
    if (limitError) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: limitError.message,
      });
    }

    // Apply bounded provider-specific default timeouts (e.g., SerpApi 18s within 20s ceiling)
    // without globally inflating timeouts for fast structured providers.
    const resolvedProviderTimeouts = this.#resolveDefaultProviderTimeouts(
      uniqueProviders,
      input.execution,
      boundedPolicy,
      effectiveBounds,
    );
    const policyWithProviderTimeouts: ExecutionPolicy = resolvedProviderTimeouts
      ? {
          ...boundedPolicy,
          providerTimeouts: resolvedProviderTimeouts,
        }
      : boundedPolicy;

    // 6. Validate provider options ceilings before assembly/dispatch.
    const mergedOptions = this.#mergeProviderOptions(input.providerOptions);
    for (const id of uniqueProviders) {
      const ceilingIssues = validateHostedProviderOptionCeilings(
        id,
        mergedOptions[id]?.options,
        effectiveBounds.maxProviderPageSize,
      );
      const firstCeilingError = ceilingIssues.find(
        (i) => i.severity === "error",
      );
      if (firstCeilingError) {
        throw new AgentRuntimeError({
          code: "LIMIT_EXCEEDED",
          message: firstCeilingError.message,
        });
      }
    }

    // 7. Build LLM runtime config and enforce Gateway LLM authorization consistently with validateRequest.
    let llmConfig: LlmRuntimeConfig | undefined;
    if (input.llm) {
      if (!this.hostBounds.allowLlmExpansion) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: "Query expansion (llm) is disabled by host policy.",
        });
      }
      if (this.executionMode === "gateway") {
        if (input.llm.provider !== "openai-compatible") {
          throw new AgentRuntimeError({
            code: "INVALID_INPUT",
            message:
              "Gateway mode only supports llm.provider = 'openai-compatible'.",
          });
        }
        if (gatewayCaps) {
          const llmCap = gatewayCaps.providers.find(
            (p) => p.id === "openai-compatible",
          );
          if (!llmCap || !llmCap.operations.includes("expand")) {
            throw new AgentRuntimeError({
              code: "AUTHORIZATION_FAILED",
              message:
                "Principal is not authorized for Gateway query expansion.",
              status: 403,
            });
          }
          if (!llmCap.available) {
            throw new AgentRuntimeError({
              code: "INVALID_INPUT",
              message:
                llmCap.unavailableReason ??
                "Gateway query expansion is disabled.",
            });
          }
          if (
            llmCap.allowedModels &&
            !llmCap.allowedModels.includes(input.llm.model)
          ) {
            throw new AgentRuntimeError({
              code: "INVALID_INPUT",
              message: `Model '${input.llm.model}' is not in the Gateway allowedModels list.`,
            });
          }
        }
        llmConfig = {
          provider: "openai-compatible",
          model: input.llm.model,
        };
      } else if (this.executionMode === "fixture") {
        if (input.llm.provider !== "mock") {
          throw new AgentRuntimeError({
            code: "INVALID_INPUT",
            message: "Fixture mode only supports llm.provider = 'mock'.",
          });
        }
        llmConfig = {
          provider: "mock",
          model: input.llm.model,
          queries: this.#options.fixtureLlmQueries?.[input.llm.model] ?? [
            `${input.query} Remote`,
          ],
        };
      } else {
        llmConfig =
          input.llm.provider === "mock"
            ? {
                provider: "mock",
                model: input.llm.model,
                queries:
                  this.#options.fixtureLlmQueries?.[input.llm.model] ?? [],
              }
            : {
                provider: "openai-compatible",
                model: input.llm.model,
                ...(this.#options.directLlmOptions
                  ? { options: this.#options.directLlmOptions }
                  : {}),
              };
      }
    }

    // 8. Enforce single non-resetting lifecycle deadline covering Core search & Gateway calls.
    const lifecycle = createRequestLifecycle({
      signal: context?.signal,
      deadlineAtMs: context?.deadlineAtMs,
      deadlineMs: policyWithProviderTimeouts.deadlineMs,
      now: () => this.#nowMs(),
    });

    try {
      if (lifecycle.isTimedOut()) {
        throw new AgentRuntimeError({
          code: "REQUEST_TIMEOUT",
          message: "Search exceeded configured lifecycle deadline.",
          status: 504,
        });
      }

      const remainingMs = lifecycle.remainingMs();
      // Leave a small grace window when an enclosing host deadline exists so Core
      // can emit a structured `deadline` result with preserved usage before the
      // outer host timer aborts the HTTP response.
      const coreBudgetMs =
        remainingMs !== undefined
          ? context?.deadlineAtMs !== undefined && remainingMs > 25
            ? Math.floor(remainingMs - 15)
            : Math.max(1, Math.floor(remainingMs))
          : undefined;
      const clampedProviderTimeouts =
        policyWithProviderTimeouts.providerTimeouts &&
        coreBudgetMs !== undefined
          ? Object.fromEntries(
              Object.entries(policyWithProviderTimeouts.providerTimeouts).map(
                ([id, ms]) => [id, Math.max(1, Math.min(ms, coreBudgetMs))],
              ),
            )
          : policyWithProviderTimeouts.providerTimeouts;
      const effectivePolicy: ExecutionPolicy =
        coreBudgetMs !== undefined
          ? {
              ...policyWithProviderTimeouts,
              deadlineMs: Math.max(
                1,
                Math.min(policyWithProviderTimeouts.deadlineMs, coreBudgetMs),
              ),
              timeoutMs: Math.max(
                1,
                Math.min(policyWithProviderTimeouts.timeoutMs, coreBudgetMs),
              ),
              ...(clampedProviderTimeouts
                ? { providerTimeouts: clampedProviderTimeouts }
                : {}),
            }
          : policyWithProviderTimeouts;

      const maxSelectedProviderTimeoutMs = Math.max(
        effectivePolicy.timeoutMs,
        ...uniqueProviders.map(
          (id) =>
            effectivePolicy.providerTimeouts?.[id] ?? effectivePolicy.timeoutMs,
        ),
      );
      const gatewayClient =
        this.executionMode === "gateway"
          ? this.#resolveGatewayClient(
              context,
              remainingMs,
              maxSelectedProviderTimeoutMs,
            )
          : undefined;

      const verificationPolicy = input.verification?.enabled
        ? {
            enabled: true,
            maxRequests: Math.min(
              input.verification.maxRequests ??
                this.hostBounds.maxVerificationRequests,
              this.hostBounds.maxVerificationRequests,
            ),
            ...(input.verification.timeoutMs !== undefined
              ? { timeoutMs: input.verification.timeoutMs }
              : {}),
          }
        : undefined;
      const publicationVerifier = verificationPolicy
        ? (this.#options.publicationVerifier ??
          createPublicPagePublicationVerifier({
            ...(this.#options.providerDeps?.fetch
              ? { fetch: this.#options.providerDeps.fetch }
              : {}),
            now: () => new Date(this.#nowMs()),
          }))
        : undefined;

      // 9. Execute shared Core search primitive (zero duplicate retries or orchestration).
      // Pass caller/shutdown signal (distinct from host deadline) so Core reports
      // `stopReason: "deadline"` on timeout and `stopReason: "cancelled"` on caller abort.
      let result: SearchResult;
      try {
        result = await executeAssembledSearch({
          request: {
            query: input.query,
            ...(input.filters !== undefined ? { filters: input.filters } : {}),
            ...(input.preferences !== undefined
              ? { preferences: input.preferences }
              : {}),
          },
          providers: uniqueProviders,
          policy: effectivePolicy,
          ...(input.llm ? { llm: input.llm } : {}),
          ...(verificationPolicy
            ? { verification: verificationPolicy, publicationVerifier }
            : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
          clock: this.#options.clock,
          assembly: {
            executionConfig: this.#options.executionConfig,
            providers: mergedOptions,
            llm: llmConfig,
            env: this.#options.directEnv,
            gatewayClient,
            gatewayDeps: this.#options.gatewayDeps,
            providerDeps: this.#options.providerDeps,
            llmFetch: this.#options.llmFetch,
            selectedProviderIds: uniqueProviders,
          },
          guardSecrets: secrets,
        });
      } catch (error) {
        if (lifecycle.isCallerCancelled()) {
          throw new AgentRuntimeError({
            code: "REQUEST_CANCELLED",
            message: "Search was cancelled.",
            status: 408,
          });
        }
        if (lifecycle.isTimedOut() || isTimeoutError(error, lifecycle)) {
          throw new AgentRuntimeError({
            code: "REQUEST_TIMEOUT",
            message: "Search exceeded configured lifecycle deadline.",
            status: 504,
          });
        }
        if (isAbortError(error, context?.signal)) {
          throw new AgentRuntimeError({
            code: "REQUEST_CANCELLED",
            message: "Search was cancelled.",
            status: 408,
          });
        }
        if (error instanceof GatewayClientError) {
          throw mapGatewayClientError(error, secrets);
        }
        if (error instanceof AgentRuntimeError) {
          throw error;
        }
        throw new AgentRuntimeError({
          code: "EXECUTION_FAILED",
          message: redactSecretText(
            error instanceof Error ? error.message : "Search execution failed.",
            secrets,
          ),
        });
      }

      // 10. Apply deterministic schema-aware response projection BEFORE serialization
      //     and byte-budget fitting (never truncates raw serialized JSON).
      const projection = input.response?.projection;
      const projected = projectSearchResult(result, projection);
      const effectiveMaxResponseBytes =
        input.response?.maxResponseBytes !== undefined
          ? Math.min(
              input.response.maxResponseBytes,
              this.hostBounds.maxResponseBytes,
            )
          : this.hostBounds.maxResponseBytes;

      const fitted = fitSearchResultToByteLimit(projected, {
        maxResponseBytes: effectiveMaxResponseBytes,
        ...(input.response?.maxResponseBytes !== undefined
          ? { requestedMaxResponseBytes: input.response.maxResponseBytes }
          : {}),
        ...(projection !== undefined ? { projection } : {}),
        measureBytes: context?.measureResponseBytes,
        secrets,
      });

      const validatedResult =
        projection === "compact"
          ? projectedSearchResultSchema.safeParse(fitted)
          : searchResultSchema.safeParse(fitted);
      if (!validatedResult.success) {
        throw new AgentRuntimeError({
          code: "EXECUTION_FAILED",
          message: "Search result failed output schema verification.",
        });
      }

      return fitted;
    } finally {
      lifecycle.dispose();
    }
  }
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntime(options);
}
