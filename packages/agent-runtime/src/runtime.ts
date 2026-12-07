import {
  EXECUTION_LIMITS,
  SearchEngine,
  employmentType,
  planFilterPushdown,
  rankingCriterionSchema,
  rankingModeSchema,
  unknownPolicySchema,
  upstreamFilterKeySchema,
  validateProviderExecutionPlan,
  type SearchClock,
  type SearchResult,
} from "@workspace/core";
import {
  GatewayClient,
  GatewayClientError,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import {
  containsAnySecret,
  normalizeSecrets,
  redactSecretText,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import {
  builtInProviders,
  findBuiltInProvider,
  webSearchScopeSchema,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import {
  BLOCKED_PROVIDERS,
  assembleSearchRuntime,
  createPlannerAdapter,
  findBlockedProvider,
  type LlmRuntimeConfig,
  type ProviderConfigEntry,
} from "./assembly.js";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";
import {
  resolveHostBounds,
  validateHostedProviderOptionCeilings,
  validatePolicyAgainstBounds,
  type AgentHostBounds,
} from "./limits.js";
import {
  AGENT_SCHEMA_VERSION,
  POROS_VERSION,
  agentSearchInputSchema,
  findForbiddenOptionKey,
  findForbiddenTopLevelKeys,
  listProvidersInputSchema,
  listProvidersResultSchema,
  searchResultSchema,
  validateRequestResultSchema,
  type AgentCapabilitiesResult,
  type AgentSearchInput,
  type ExecutionMode,
  type ListProvidersInput,
  type ListProvidersResult,
  type ProviderPlanValidation,
  type ProviderStatusEntry,
  type ValidateRequestResult,
  type ValidationIssue,
} from "./schemas.js";

export interface AgentCallContext {
  readonly signal?: AbortSignal;
  /**
   * Optional per-request Gateway Bearer token (e.g., forwarded from an HTTP
   * Authorization header in remote MCP Workers). Never accepted from tool input.
   */
  readonly gatewayToken?: string;
  /**
   * Optional pre-verified Gateway capabilities snapshot for this single request.
   */
  readonly gatewayCapabilities?: CapabilitiesResponse;
}

export interface AgentRuntimeAuthMetadata {
  readonly required: boolean;
  readonly scheme: "bearer-token" | "none";
  readonly credentialSource:
    | "http-authorization-header"
    | "runtime-environment"
    | "none";
}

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
  readonly llmFetch?: typeof fetch;
  readonly clock?: SearchClock;
  readonly authMetadata?: AgentRuntimeAuthMetadata;
  readonly version?: string;
}

const MAX_VALIDATION_INPUT_BYTES = 128 * 1024;

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof DOMException && error.name === "AbortError") return true;
  if (error instanceof Error && error.name === "AbortError") return true;
  return false;
}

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
    case "PROVIDER_TIMEOUT":
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
    case "UPSTREAM_INVALID_RESPONSE":
      return new AgentRuntimeError({
        code: "GATEWAY_UNAVAILABLE",
        message: message || "Poros Gateway is unavailable.",
        retryable: error.retryable,
        status: error.status,
      });
    default:
      return new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: message || "Gateway execution failed.",
        retryable: error.retryable,
        status: error.status,
      });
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

  getRedactSecrets(context?: AgentCallContext): string[] {
    const secrets: (string | undefined)[] = [];
    if (
      this.#options.executionConfig.mode === "gateway" &&
      this.#options.executionConfig.gateway
    ) {
      secrets.push(this.#options.executionConfig.gateway.token);
    }
    if (context?.gatewayToken) {
      secrets.push(context.gatewayToken);
    }
    if (
      this.#options.executionConfig.mode === "direct" &&
      this.#options.directEnv
    ) {
      for (const descriptor of builtInProviders) {
        for (const envVar of descriptor.credentialEnvVars) {
          secrets.push(this.#options.directEnv[envVar]);
        }
      }
      secrets.push(this.#options.directEnv.OPENAI_API_KEY);
    }
    return normalizeSecrets(secrets);
  }

  #resolveGatewayClient(context?: AgentCallContext): GatewayClient {
    if (this.#options.executionConfig.mode !== "gateway") {
      throw new AgentRuntimeError({
        code: "CONFIGURATION_ERROR",
        message: "Gateway client is only available in gateway mode.",
      });
    }

    const perRequestToken = context?.gatewayToken?.trim();
    const baseUrl =
      this.#options.gatewayBaseUrlOverride ??
      this.#options.executionConfig.gateway?.baseUrl;

    if (perRequestToken && baseUrl) {
      return new GatewayClient(
        {
          baseUrl,
          token: perRequestToken,
          allowInsecureLocalhost:
            this.#options.allowInsecureLocalhost ??
            baseUrl.startsWith("http://"),
          timeoutMs: this.hostBounds.maxTimeoutMs,
          maxResponseBytes: this.hostBounds.maxResponseBytes,
        },
        this.#options.gatewayDeps,
      );
    }

    if (this.#options.executionConfig.gateway) {
      return new GatewayClient(
        {
          baseUrl: this.#options.executionConfig.gateway.baseUrl,
          token: this.#options.executionConfig.gateway.token,
          allowInsecureLocalhost:
            this.#options.executionConfig.gateway.baseUrl.startsWith("http://"),
          timeoutMs: Math.min(
            this.#options.executionConfig.gateway.timeoutMs,
            this.hostBounds.maxTimeoutMs,
          ),
          maxResponseBytes: Math.min(
            this.#options.executionConfig.gateway.maxResponseBytes,
            this.hostBounds.maxResponseBytes,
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
    const merged: Record<string, ProviderConfigEntry> = {};
    for (const [id, opts] of Object.entries(
      this.#options.defaultProviderOptions ?? {},
    )) {
      merged[id] = { enabled: true, options: { ...opts } };
    }
    for (const [id, opts] of Object.entries(inputOptions ?? {})) {
      merged[id] = {
        enabled: true,
        options: { ...merged[id]?.options, ...opts },
      };
    }
    return merged;
  }

  getCapabilities(): AgentCapabilitiesResult {
    const availableExecutionModes: ExecutionMode[] = this.#options
      .availableExecutionModes
      ? [...this.#options.availableExecutionModes]
      : [this.executionMode];

    const auth = this.#options.authMetadata ?? {
      required: this.executionMode === "gateway",
      scheme: this.executionMode === "gateway" ? "bearer-token" : "none",
      credentialSource:
        this.executionMode === "gateway" ? "runtime-environment" : "none",
    };

    return {
      schemaVersion: AGENT_SCHEMA_VERSION,
      porosVersion: this.version,
      supportedSearchSchemaVersions: [1],
      executionMode: this.executionMode,
      availableExecutionModes,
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
          maxDeadlineMs: EXECUTION_LIMITS.maxDeadlineMs,
        },
        hostBounds: {
          maxProviders: this.hostBounds.maxProviders,
          maxConcurrency: this.hostBounds.maxConcurrency,
          maxResults: this.hostBounds.maxResults,
          maxCandidates: this.hostBounds.maxCandidates,
          maxProviderPageSize: this.hostBounds.maxProviderPageSize,
          maxRequestBudget: this.hostBounds.maxRequestBudget,
          maxTotalRequestBudget: this.hostBounds.maxTotalRequestBudget,
          maxRetries: this.hostBounds.maxRetries,
          maxTimeoutMs: this.hostBounds.maxTimeoutMs,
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
        queryExpansion: this.hostBounds.allowLlmExpansion,
        scopeAwareDiscovery: true,
        webDiscoveryScopes: [...webSearchScopeSchema.options],
        fixtureMode: availableExecutionModes.includes("fixture"),
      },
      authentication: {
        ...auth,
        oauthSupported: false,
        oauthExtensionBoundary:
          "Bearer token authentication is supported in v0.3; OAuth 2.1 / OIDC identity verification is planned behind McpRequestAuthenticator.",
      },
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
      let capabilities: CapabilitiesResponse;
      if (context?.gatewayCapabilities) {
        capabilities = context.gatewayCapabilities;
      } else {
        const client = this.#resolveGatewayClient(context);
        try {
          capabilities = await client.capabilities(context?.signal);
        } catch (error) {
          if (isAbortError(error, context?.signal)) {
            throw new AgentRuntimeError({
              code: "REQUEST_CANCELLED",
              message: "Request was cancelled.",
              status: 408,
            });
          }
          if (error instanceof GatewayClientError) {
            throw mapGatewayClientError(error, secrets);
          }
          throw new AgentRuntimeError({
            code: "GATEWAY_UNAVAILABLE",
            message: "Unable to query Poros Gateway capabilities.",
            retryable: true,
          });
        }
      }

      const capMap = new Map(capabilities.providers.map((p) => [p.id, p]));
      const providers: ProviderStatusEntry[] = [];

      for (const descriptor of builtInProviders) {
        const cap = capMap.get(descriptor.id);
        const hasDefaultConfig = Boolean(
          this.#options.defaultProviderOptions?.[descriptor.id],
        );
        if (!cap) {
          providers.push({
            id: descriptor.id,
            category: descriptor.category,
            status: "unauthorized",
            supported: true,
            authorized: false,
            configured: hasDefaultConfig,
            available: false,
            requiresConfig: descriptor.requiresConfig,
            fixture: descriptor.fixture ?? false,
            operations: [],
            capabilities: descriptor.capabilities,
            reason: "Not authorized for the current principal on this Gateway.",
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

        providers.push({
          id: descriptor.id,
          category: cap.category,
          status,
          supported: true,
          authorized: true,
          configured: !cap.requiresConfig || hasDefaultConfig,
          available: cap.available,
          requiresConfig: cap.requiresConfig,
          fixture: cap.fixture,
          operations: [...cap.operations],
          capabilities: cap.capabilities ?? descriptor.capabilities,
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
        providers.push({
          id: llmCap.id,
          category: llmCap.category,
          status: llmCap.available ? "available" : "disabled",
          supported: true,
          authorized: true,
          configured: llmCap.available,
          available: llmCap.available,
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
        providers,
        limits: {
          maxProviders: this.hostBounds.maxProviders,
          maxPageSize: Math.min(
            this.hostBounds.maxProviderPageSize,
            capabilities.limits.maxPageSize,
          ),
          maxTimeoutMs: Math.min(
            this.hostBounds.maxTimeoutMs,
            capabilities.limits.maxTimeoutMs,
          ),
          maxRequestBudget: this.hostBounds.maxRequestBudget,
          maxTotalRequestBudget: this.hostBounds.maxTotalRequestBudget,
        },
      });
    }

    if (this.executionMode === "fixture") {
      const providers: ProviderStatusEntry[] = builtInProviders.map(
        (descriptor) => {
          const isMock = descriptor.id === "mock";
          return {
            id: descriptor.id,
            category: descriptor.category,
            status: isMock ? "available" : "disabled",
            supported: true,
            authorized: isMock,
            configured: isMock,
            available: isMock,
            requiresConfig: descriptor.requiresConfig,
            fixture: descriptor.fixture ?? false,
            operations: isMock ? ["search"] : [],
            capabilities: descriptor.capabilities,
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
        const reason = sanitizeDirectReason(
          descriptor.id,
          !hasConfig,
          hasCredentials,
        );
        return {
          id: descriptor.id,
          category: descriptor.category,
          status,
          supported: true,
          authorized: true,
          configured: hasConfig && hasCredentials,
          available,
          requiresConfig: descriptor.requiresConfig,
          fixture: descriptor.fixture ?? false,
          operations: ["search"],
          capabilities: descriptor.capabilities,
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

    const input = parsed.data;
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
    const { issues: policyIssues, boundedPolicy } = validatePolicyAgainstBounds(
      input.execution,
      this.hostBounds,
    );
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
          message: "Offline fixture mode only supports llm.provider = 'mock'.",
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
        withheldForRecallFilters: pushdown.withheldForRecall,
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
    }

    // 8. Optional read-only Gateway capability validation (zero upstream credits).
    let gatewayValidated = false;
    let gatewaySkippedReason: string | undefined;

    if (this.executionMode !== "gateway") {
      gatewaySkippedReason = `Running in ${this.executionMode} mode; Gateway capability validation does not apply.`;
    } else if (!checkGateway) {
      gatewaySkippedReason =
        "Gateway validation disabled by checkGateway=false.";
    } else {
      try {
        const capabilities =
          context?.gatewayCapabilities ??
          (await this.#resolveGatewayClient(context).capabilities(
            context?.signal,
          ));
        gatewayValidated = true;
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
      }
    }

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
        ...(effectiveTotalBudget !== undefined ? { effectiveTotalBudget } : {}),
        totalBudgetSufficient,
      },
      effectiveLimits: {
        concurrency: boundedPolicy.concurrency,
        maxResults: boundedPolicy.maxResults,
        ...(boundedPolicy.maxCandidates !== undefined
          ? { maxCandidates: boundedPolicy.maxCandidates }
          : {}),
        ...(boundedPolicy.providerPageSize !== undefined
          ? { providerPageSize: boundedPolicy.providerPageSize }
          : {}),
        requestBudget: boundedPolicy.requestBudget,
        ...(boundedPolicy.totalRequestBudget !== undefined
          ? { totalRequestBudget: boundedPolicy.totalRequestBudget }
          : {}),
        retries: boundedPolicy.retries,
        timeoutMs: boundedPolicy.timeoutMs,
        deadlineMs: boundedPolicy.deadlineMs,
      },
    });
  }

  async search(
    rawInput: AgentSearchInput | unknown,
    context?: AgentCallContext,
  ): Promise<SearchResult> {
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

    const input = parsed.data;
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

    // 5. Enforce host execution bounds (reject explicit caller overrides above host bounds).
    const { issues: policyIssues, boundedPolicy } = validatePolicyAgainstBounds(
      input.execution,
      this.hostBounds,
    );
    const limitError = policyIssues.find((i) => i.severity === "error");
    if (limitError) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: limitError.message,
      });
    }

    // 6. Validate provider options ceilings before assembly/dispatch.
    const mergedOptions = this.#mergeProviderOptions(input.providerOptions);
    for (const id of uniqueProviders) {
      const ceilingIssues = validateHostedProviderOptionCeilings(
        id,
        mergedOptions[id]?.options,
        this.hostBounds.maxProviderPageSize,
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

    // 7. Build LLM runtime config if requested.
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

    // 8. Assemble shared Core SearchEngine with Gateway/Direct/Fixture executors.
    const gatewayClient =
      this.executionMode === "gateway"
        ? this.#resolveGatewayClient(context)
        : undefined;

    const assembled = assembleSearchRuntime({
      executionConfig: this.#options.executionConfig,
      providers: mergedOptions,
      llm: llmConfig,
      env: this.#options.directEnv,
      gatewayClient,
      gatewayDeps: this.#options.gatewayDeps,
      providerDeps: this.#options.providerDeps,
      llmFetch: this.#options.llmFetch,
      selectedProviderIds: uniqueProviders,
    });

    const engine = new SearchEngine(
      assembled.registry,
      this.#options.clock,
      assembled.expanders,
    );

    // 9. Execute Core search (zero duplicate retries or orchestration).
    let result: SearchResult;
    try {
      result = await engine.search(
        {
          query: input.query,
          ...(input.filters !== undefined ? { filters: input.filters } : {}),
          ...(input.preferences !== undefined
            ? { preferences: input.preferences }
            : {}),
        },
        {
          providers: uniqueProviders,
          policy: boundedPolicy,
          ...(input.llm ? { llm: input.llm } : {}),
          ...(context?.signal ? { signal: context.signal } : {}),
        },
      );
    } catch (error) {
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

    // 10. Validate envelope, enforce response size ceiling, and guard against secret leakage.
    if (containsAnySecret(result, secrets)) {
      throw new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message:
          "Search result was blocked by output secret-redaction safeguard.",
      });
    }

    const encodedBytes = new TextEncoder().encode(
      JSON.stringify(result),
    ).byteLength;
    if (encodedBytes > this.hostBounds.maxResponseBytes) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: `Search result size (${encodedBytes} bytes) exceeded host response bound (${this.hostBounds.maxResponseBytes} bytes). Lower execution.maxResults and retry.`,
      });
    }

    const validatedResult = searchResultSchema.safeParse(result);
    if (!validatedResult.success) {
      throw new AgentRuntimeError({
        code: "EXECUTION_FAILED",
        message: "Search result failed output schema verification.",
      });
    }

    return result;
  }
}

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
  return new AgentRuntime(options);
}
