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
  readonly optionNames?: string[];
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

function shouldBuildProvider(
  descriptor: (typeof builtInProviders)[number],
  settings:
    | { enabled?: boolean; options?: Record<string, unknown> }
    | undefined,
  selectedSet: ReadonlySet<string> | undefined,
): boolean {
  if (selectedSet) return selectedSet.has(descriptor.id);
  return (
    !descriptor.requiresConfig ||
    Boolean(settings?.enabled || settings?.options)
  );
}

function buildBaseCatalogEntry(
  descriptor: (typeof builtInProviders)[number],
  settings:
    | { enabled?: boolean; options?: Record<string, unknown> }
    | undefined,
  overrides: Pick<
    CatalogEntry,
    "enabled" | "configured" | "ready" | "credentials" | "capabilities"
  >,
): CatalogEntry {
  return {
    id: descriptor.id,
    category: descriptor.category,
    ...overrides,
    ...(descriptor.optionNames ? { optionNames: descriptor.optionNames } : {}),
    requiresConfig: descriptor.requiresConfig,
    fixture: descriptor.fixture ?? false,
    ...(descriptor.setupHint ? { setupHint: descriptor.setupHint } : {}),
  };
}

function buildGatewayClient(
  params: AssembleRuntimeParams,
  executionConfig: Extract<
    AssembleRuntimeParams["executionConfig"],
    { readonly mode: "gateway" }
  >,
): GatewayClient {
  if (!params.gatewayClient && !executionConfig.gateway) {
    throw new AgentRuntimeError({
      code: "CONFIGURATION_ERROR",
      message:
        executionConfig.configError ??
        "Gateway mode requires POROS_GATEWAY_URL and POROS_GATEWAY_TOKEN (no fallback to direct mode).",
    });
  }
  const gw = executionConfig.gateway;
  return (
    params.gatewayClient ??
    new GatewayClient(
      {
        baseUrl: gw!.baseUrl,
        token: gw!.token,
        allowInsecureLocalhost: gw!.baseUrl.startsWith("http://"),
        timeoutMs: gw!.timeoutMs,
        maxResponseBytes: gw!.maxResponseBytes,
      },
      params.gatewayDeps,
    )
  );
}

function assembleGatewayRuntime(
  params: AssembleRuntimeParams,
  executionConfig: Extract<
    AssembleRuntimeParams["executionConfig"],
    { readonly mode: "gateway" }
  >,
  registry: ProviderRegistry,
  selectedSet: ReadonlySet<string> | undefined,
): AssembledRuntime {
  const client = buildGatewayClient(params, executionConfig);
  const catalog = builtInProviders.map((descriptor) => {
    const settings = params.providers?.[descriptor.id];
    let plannerAdapter: SearchProvider | undefined;
    if (shouldBuildProvider(descriptor, settings, selectedSet)) {
      plannerAdapter = createPlannerAdapter(descriptor.id, settings?.options);
      registry.register(
        createGatewaySearchProvider({
          id: descriptor.id,
          capabilities: plannerAdapter.capabilities,
          discovery: plannerAdapter.discovery,
          enrichment: plannerAdapter.enrichment,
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
    return buildBaseCatalogEntry(descriptor, settings, {
      enabled: settings?.enabled ?? false,
      configured: settings !== undefined,
      ready: Boolean(plannerAdapter),
      credentials: "gateway-managed",
      capabilities: plannerAdapter?.capabilities ?? descriptor.capabilities,
    });
  });

  const expanders: QueryExpander[] = [];
  if (params.llm) {
    expanders.push(
      params.llm.provider === "mock"
        ? createMockQueryExpander({ [params.llm.model]: params.llm.queries })
        : createGatewayQueryExpander(client, "openai-compatible"),
    );
  }
  return { registry, catalog, expanders, gatewayClient: client };
}

function assembleFixtureRuntime(
  params: AssembleRuntimeParams,
  registry: ProviderRegistry,
  selectedSet: ReadonlySet<string> | undefined,
): AssembledRuntime {
  const catalog = builtInProviders.map((descriptor) => {
    const settings = params.providers?.[descriptor.id];
    const isMock = descriptor.id === "mock";
    let adapter: SearchProvider | undefined;
    if (isMock && (!selectedSet || selectedSet.has("mock"))) {
      adapter = createPlannerAdapter("mock", settings?.options);
      registry.register(adapter);
    }
    return buildBaseCatalogEntry(descriptor, settings, {
      enabled: isMock,
      configured: isMock || settings !== undefined,
      ready: isMock && Boolean(adapter),
      credentials: "not-required",
      capabilities: adapter?.capabilities ?? descriptor.capabilities,
    });
  });
  const expanders: QueryExpander[] =
    params.llm?.provider === "mock"
      ? [createMockQueryExpander({ [params.llm.model]: params.llm.queries })]
      : [];
  return { registry, catalog, expanders, gatewayClient: undefined };
}

function createDirectAdapterOrThrow(
  descriptor: (typeof builtInProviders)[number],
  options: Record<string, unknown> | undefined,
  deps: ProviderRuntimeDependencies,
): SearchProvider {
  try {
    return descriptor.create(options, deps);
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

function createDirectExpanders(
  params: AssembleRuntimeParams,
  env: Record<string, string | undefined>,
): QueryExpander[] {
  if (!params.llm) return [];
  if (params.llm.provider === "mock") {
    return [
      createMockQueryExpander({ [params.llm.model]: params.llm.queries }),
    ];
  }
  try {
    return [
      createOpenAICompatibleQueryExpander(params.llm.options, {
        resolveCredential: environmentLlmCredentialResolver(env),
        ...(params.llmFetch ? { fetch: params.llmFetch } : {}),
      }),
    ];
  } catch {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "Invalid options in llm.",
    });
  }
}

function resolveDirectCredentialStatus(
  descriptor: (typeof builtInProviders)[number],
  options: Record<string, unknown> | undefined,
  env: Record<string, string | undefined>,
): { status: CatalogEntry["credentials"]; hasCredentials: boolean } {
  const sandboxNoKey =
    (descriptor.id === "jobspipe" || descriptor.id === "thejobsapi") &&
    options?.sandbox === true;
  const needsCredentials =
    descriptor.credentialEnvVars.length > 0 && !sandboxNoKey;
  if (!needsCredentials) {
    return { status: "not-required", hasCredentials: true };
  }
  const hasCredentials = descriptor.credentialEnvVars.some((name) =>
    Boolean(env[name]),
  );
  return { status: hasCredentials ? "present" : "missing", hasCredentials };
}

function assembleDirectRuntime(
  params: AssembleRuntimeParams,
  registry: ProviderRegistry,
  selectedSet: ReadonlySet<string> | undefined,
): AssembledRuntime {
  const env = params.env ?? {};
  const deps: ProviderRuntimeDependencies = {
    resolveCredential: environmentCredentialResolver(env),
    ...params.providerDeps,
  };
  const catalog = builtInProviders.map((descriptor) => {
    const settings = params.providers?.[descriptor.id];
    let adapter: SearchProvider | undefined;
    if (shouldBuildProvider(descriptor, settings, selectedSet)) {
      adapter = createDirectAdapterOrThrow(descriptor, settings?.options, deps);
      registry.register(adapter);
    }
    const creds = resolveDirectCredentialStatus(
      descriptor,
      settings?.options,
      env,
    );
    return buildBaseCatalogEntry(descriptor, settings, {
      enabled: settings?.enabled ?? false,
      configured: settings !== undefined,
      ready: Boolean(adapter) && creds.hasCredentials,
      credentials: creds.status,
      capabilities: adapter?.capabilities ?? descriptor.capabilities,
    });
  });
  return {
    registry,
    catalog,
    expanders: createDirectExpanders(params, env),
    gatewayClient: undefined,
  };
}

export function assembleSearchRuntime(
  params: AssembleRuntimeParams,
): AssembledRuntime {
  const registry = new ProviderRegistry();
  const selectedSet = params.selectedProviderIds
    ? new Set(params.selectedProviderIds)
    : undefined;
  if (params.executionConfig.mode === "gateway") {
    return assembleGatewayRuntime(
      params,
      params.executionConfig,
      registry,
      selectedSet,
    );
  }
  if (params.executionConfig.mode === "fixture") {
    return assembleFixtureRuntime(params, registry, selectedSet);
  }
  return assembleDirectRuntime(params, registry, selectedSet);
}
