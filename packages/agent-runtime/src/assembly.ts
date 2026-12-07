import {
  ProviderRegistry,
  type ProviderCapabilities,
  type QueryExpander,
  type SearchProvider,
} from "@workspace/core";
import {
  GatewayClient,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
  type GatewayClientDependencies,
} from "@workspace/gateway-client";
import {
  createMockQueryExpander,
  createOpenAICompatibleQueryExpander,
  environmentLlmCredentialResolver,
} from "@workspace/llm";
import {
  builtInProviders,
  environmentCredentialResolver,
  findBuiltInProvider,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import { AgentRuntimeError, type ResolvedExecutionConfig } from "./config.js";

export interface BlockedProviderInfo {
  readonly id: string;
  readonly category: "job-search" | "web-search" | "ats" | "fixture" | "llm";
  readonly reason: string;
}

export const BLOCKED_PROVIDERS: readonly BlockedProviderInfo[] = [
  {
    id: "hiringcafe",
    category: "job-search",
    reason:
      "HiringCafe has no standalone commercial REST API and remains deferred.",
  },
];

export function findBlockedProvider(
  id: string,
): BlockedProviderInfo | undefined {
  return BLOCKED_PROVIDERS.find((entry) => entry.id === id);
}

export interface ProviderConfigEntry {
  readonly enabled?: boolean;
  readonly options?: Record<string, unknown>;
}

export type LlmRuntimeConfig =
  | {
      readonly provider: "mock";
      readonly model: string;
      readonly queries: string[];
    }
  | {
      readonly provider: "openai-compatible";
      readonly model: string;
      readonly options?: Record<string, unknown>;
    };

export interface CatalogEntry {
  readonly id: string;
  readonly category: "job-search" | "web-search" | "ats" | "fixture";
  readonly enabled: boolean;
  readonly configured: boolean;
  readonly ready: boolean;
  readonly requiresConfig: boolean;
  readonly credentials:
    | "gateway-managed"
    | "not-required"
    | "present"
    | "missing";
  readonly capabilities: ProviderCapabilities;
  readonly fixture: boolean;
  readonly setupHint?: string;
}

export interface AssembleRuntimeParams {
  readonly executionConfig: ResolvedExecutionConfig;
  readonly providers?: Readonly<Record<string, ProviderConfigEntry>>;
  readonly llm?: LlmRuntimeConfig;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly gatewayClient?: GatewayClient;
  readonly gatewayDeps?: GatewayClientDependencies;
  readonly providerDeps?: Partial<ProviderRuntimeDependencies>;
  readonly llmFetch?: typeof fetch;
  /**
   * Optional explicit provider IDs to build/validate. When omitted, builds all
   * non-config-required providers plus any configured providers (CLI default).
   */
  readonly selectedProviderIds?: readonly string[];
}

export interface AssembledRuntime {
  readonly registry: ProviderRegistry;
  readonly catalog: CatalogEntry[];
  readonly expanders: QueryExpander[];
  readonly gatewayClient: GatewayClient | undefined;
}

export function createPlannerAdapter(
  providerId: string,
  options: Record<string, unknown> | undefined,
): SearchProvider {
  const descriptor = findBuiltInProvider(providerId);
  if (!descriptor) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: `Unknown provider '${providerId}'.`,
    });
  }
  try {
    return descriptor.create(options, {});
  } catch {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message:
        descriptor.requiresConfig && descriptor.setupHint
          ? descriptor.setupHint
          : `Invalid options for ${descriptor.id}.`,
    });
  }
}

export function assembleSearchRuntime(
  params: AssembleRuntimeParams,
): AssembledRuntime {
  const { executionConfig } = params;
  const registry = new ProviderRegistry();
  const env = params.env ?? {};
  const selectedSet = params.selectedProviderIds
    ? new Set(params.selectedProviderIds)
    : undefined;

  if (executionConfig.mode === "gateway") {
    if (!params.gatewayClient && !executionConfig.gateway) {
      throw new AgentRuntimeError({
        code: "CONFIGURATION_ERROR",
        message:
          executionConfig.configError ??
          "Gateway mode requires POROS_GATEWAY_URL and POROS_GATEWAY_TOKEN (no fallback to direct mode).",
      });
    }

    const client =
      params.gatewayClient ??
      new GatewayClient(
        {
          baseUrl: executionConfig.gateway!.baseUrl,
          token: executionConfig.gateway!.token,
          allowInsecureLocalhost:
            executionConfig.gateway!.baseUrl.startsWith("http://"),
          timeoutMs: executionConfig.gateway!.timeoutMs,
          maxResponseBytes: executionConfig.gateway!.maxResponseBytes,
        },
        params.gatewayDeps,
      );

    const catalog: CatalogEntry[] = builtInProviders.map((descriptor) => {
      const settings = params.providers?.[descriptor.id];
      const shouldBuild = selectedSet
        ? selectedSet.has(descriptor.id)
        : !descriptor.requiresConfig ||
          Boolean(settings?.enabled || settings?.options);

      let plannerAdapter: SearchProvider | undefined;
      if (shouldBuild) {
        plannerAdapter = createPlannerAdapter(descriptor.id, settings?.options);
        registry.register(
          createGatewaySearchProvider({
            id: descriptor.id,
            capabilities: plannerAdapter.capabilities,
            ...(settings?.options !== undefined
              ? { options: settings.options }
              : {}),
            ...(plannerAdapter.planExecution
              ? { planExecution: plannerAdapter.planExecution }
              : {}),
            client,
          }),
        );
      }

      return {
        id: descriptor.id,
        category: descriptor.category,
        enabled: settings?.enabled ?? false,
        configured: settings !== undefined,
        ready: Boolean(plannerAdapter),
        requiresConfig: descriptor.requiresConfig,
        credentials: "gateway-managed",
        capabilities: plannerAdapter?.capabilities ?? descriptor.capabilities,
        fixture: descriptor.fixture ?? false,
        ...(descriptor.setupHint ? { setupHint: descriptor.setupHint } : {}),
      };
    });

    const expanders: QueryExpander[] = [];
    if (params.llm) {
      if (params.llm.provider === "mock") {
        expanders.push(
          createMockQueryExpander({ [params.llm.model]: params.llm.queries }),
        );
      } else {
        expanders.push(createGatewayQueryExpander(client, "openai-compatible"));
      }
    }

    return { registry, catalog, expanders, gatewayClient: client };
  }

  if (executionConfig.mode === "fixture") {
    const catalog: CatalogEntry[] = builtInProviders.map((descriptor) => {
      const settings = params.providers?.[descriptor.id];
      const isMock = descriptor.id === "mock";
      let adapter: SearchProvider | undefined;
      if (isMock && (!selectedSet || selectedSet.has("mock"))) {
        adapter = createPlannerAdapter("mock", settings?.options);
        registry.register(adapter);
      }
      return {
        id: descriptor.id,
        category: descriptor.category,
        enabled: isMock,
        configured: isMock || settings !== undefined,
        ready: isMock && Boolean(adapter),
        requiresConfig: descriptor.requiresConfig,
        credentials: "not-required",
        capabilities: adapter?.capabilities ?? descriptor.capabilities,
        fixture: descriptor.fixture ?? false,
        ...(descriptor.setupHint ? { setupHint: descriptor.setupHint } : {}),
      };
    });

    const expanders: QueryExpander[] = [];
    if (params.llm?.provider === "mock") {
      expanders.push(
        createMockQueryExpander({ [params.llm.model]: params.llm.queries }),
      );
    }
    return { registry, catalog, expanders, gatewayClient: undefined };
  }

  // Explicit Direct mode
  const deps: ProviderRuntimeDependencies = {
    resolveCredential: environmentCredentialResolver(env),
    ...params.providerDeps,
  };

  const catalog: CatalogEntry[] = builtInProviders.map((descriptor) => {
    const settings = params.providers?.[descriptor.id];
    const shouldBuild = selectedSet
      ? selectedSet.has(descriptor.id)
      : !descriptor.requiresConfig ||
        Boolean(settings?.enabled || settings?.options);

    let adapter: SearchProvider | undefined;
    if (shouldBuild) {
      try {
        adapter = descriptor.create(settings?.options, deps);
      } catch {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message:
            descriptor.requiresConfig && descriptor.setupHint
              ? descriptor.setupHint
              : `Invalid options for ${descriptor.id}.`,
        });
      }
      registry.register(adapter);
    }

    const sandboxNoKey =
      descriptor.id === "jobspipe" && settings?.options?.sandbox === true;
    const needsCredentials =
      descriptor.credentialEnvVars.length > 0 && !sandboxNoKey;
    const hasCredentials =
      !needsCredentials ||
      descriptor.credentialEnvVars.some((name) => Boolean(env[name]));

    return {
      id: descriptor.id,
      category: descriptor.category,
      enabled: settings?.enabled ?? false,
      configured: settings !== undefined,
      ready: Boolean(adapter) && hasCredentials,
      requiresConfig: descriptor.requiresConfig,
      credentials: !needsCredentials
        ? "not-required"
        : hasCredentials
          ? "present"
          : "missing",
      capabilities: adapter?.capabilities ?? descriptor.capabilities,
      fixture: descriptor.fixture ?? false,
      ...(descriptor.setupHint ? { setupHint: descriptor.setupHint } : {}),
    };
  });

  const expanders: QueryExpander[] = [];
  if (params.llm) {
    if (params.llm.provider === "mock") {
      expanders.push(
        createMockQueryExpander({ [params.llm.model]: params.llm.queries }),
      );
    } else {
      try {
        expanders.push(
          createOpenAICompatibleQueryExpander(params.llm.options, {
            resolveCredential: environmentLlmCredentialResolver(env),
            ...(params.llmFetch ? { fetch: params.llmFetch } : {}),
          }),
        );
      } catch {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: "Invalid options in llm.",
        });
      }
    }
  }

  return { registry, catalog, expanders, gatewayClient: undefined };
}
