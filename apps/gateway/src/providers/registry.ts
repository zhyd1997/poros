import { HOSTED_EXECUTION_BOUNDS, type SearchProvider } from "@workspace/core";
import {
  GATEWAY_LIMITS,
  type GatewayOperation,
  type GatewayProviderCapability,
  type GatewayProviderCategory,
} from "@workspace/gateway-contracts";
import { createOpenAICompatibleQueryExpander } from "@workspace/llm";
import {
  builtInProviders,
  findBuiltInProvider,
  type ProviderDescriptor,
  type ProviderRuntimeDependencies,
} from "@workspace/providers";
import {
  quotaUnitsForOperation,
  type GatewayRuntimeConfig,
} from "../config.js";
import type { ProviderCredentials } from "../credentials/resolver.js";

export interface RegisteredGatewayProvider {
  readonly id: string;
  readonly category: GatewayProviderCategory;
  readonly operations: readonly GatewayOperation[];
  readonly available: boolean;
  readonly unavailableReason?: string;
  readonly descriptor?: ProviderDescriptor;
  readonly expensive: boolean;
}

const EXPENSIVE_PROVIDERS = new Set([
  "exa",
  "firecrawl",
  "serpapi",
  "theirstack",
  "openai-compatible",
]);

export function listGatewayProviders(
  config: GatewayRuntimeConfig,
): RegisteredGatewayProvider[] {
  const entries: RegisteredGatewayProvider[] = builtInProviders.map(
    (descriptor) => {
      const isMockDisabled =
        descriptor.id === "mock" && !config.enableMockProvider;
      return {
        id: descriptor.id,
        category: descriptor.category,
        operations: ["search"],
        available: !isMockDisabled,
        ...(isMockDisabled
          ? {
              unavailableReason:
                "Mock fixture provider is disabled in this environment.",
            }
          : {}),
        descriptor,
        expensive: EXPENSIVE_PROVIDERS.has(descriptor.id),
      };
    },
  );

  // Documented blocked provider (deferred — no commercial REST API).
  entries.push({
    id: "hiringcafe",
    category: "job-search",
    operations: ["search"],
    available: false,
    unavailableReason:
      "HiringCafe has no standalone commercial REST API and remains deferred.",
    expensive: false,
  });

  // Optional bounded LLM query expansion (server-configured origin & model allowlist).
  entries.push({
    id: "openai-compatible",
    category: "llm",
    operations: ["expand"],
    available: config.llmPolicy !== null,
    ...(config.llmPolicy === null
      ? {
          unavailableReason:
            "LLM query expansion is disabled by server configuration.",
        }
      : {}),
    expensive: true,
  });

  return entries;
}

export function findGatewayProvider(
  providerId: string,
  config: GatewayRuntimeConfig,
): RegisteredGatewayProvider | undefined {
  return listGatewayProviders(config).find((entry) => entry.id === providerId);
}

export function toPublicCapability(
  entry: RegisteredGatewayProvider,
  config: GatewayRuntimeConfig,
  allowedOperations: readonly GatewayOperation[],
): GatewayProviderCapability {
  const permittedOps = entry.operations.filter((op) =>
    allowedOperations.includes(op),
  );
  const quotaUnits: Partial<Record<GatewayOperation, number>> = {};
  for (const op of permittedOps) {
    quotaUnits[op] = quotaUnitsForOperation(config, op);
  }
  return {
    id: entry.id,
    category: entry.category,
    operations: permittedOps.length > 0 ? permittedOps : [...entry.operations],
    ...(entry.descriptor
      ? { capabilities: entry.descriptor.capabilities }
      : {}),
    available: entry.available,
    ...(entry.unavailableReason
      ? { unavailableReason: entry.unavailableReason }
      : {}),
    requiresConfig: entry.descriptor?.requiresConfig ?? false,
    fixture: entry.descriptor?.fixture ?? false,
    quotaUnits,
    ...(entry.id === "openai-compatible" && config.llmPolicy
      ? { allowedModels: [...config.llmPolicy.allowedModels] }
      : {}),
  };
}

/**
 * Validate and enforce server-side upper bounds on client-supplied provider
 * options before creating a provider adapter instance.
 */
export function instantiateGatewaySearchProvider(params: {
  providerId: string;
  options: Record<string, unknown> | undefined;
  credentials: ProviderCredentials;
  fetchImpl: typeof fetch;
  now: () => Date;
}): SearchProvider {
  const descriptor = findBuiltInProvider(params.providerId);
  if (!descriptor) {
    throw new TypeError("Unknown search provider.");
  }

  const sanitizedOptions = params.options ? { ...params.options } : undefined;

  if (
    params.providerId === "greenhouse" &&
    sanitizedOptions &&
    Array.isArray(sanitizedOptions.boards) &&
    sanitizedOptions.boards.length > GATEWAY_LIMITS.maxGreenhouseBoards
  ) {
    throw new TypeError(
      `Greenhouse boards option exceeds maximum limit (${GATEWAY_LIMITS.maxGreenhouseBoards}).`,
    );
  }

  if (
    sanitizedOptions &&
    typeof sanitizedOptions.maxResultsPerQuery === "number" &&
    sanitizedOptions.maxResultsPerQuery >
      HOSTED_EXECUTION_BOUNDS.maxProviderPageSize
  ) {
    sanitizedOptions.maxResultsPerQuery =
      HOSTED_EXECUTION_BOUNDS.maxProviderPageSize;
  }

  const deps: ProviderRuntimeDependencies = {
    fetch: params.fetchImpl,
    now: params.now,
    maxResponseBytes: GATEWAY_LIMITS.maxResponseBodyBytes,
    resolveCredential: (envName) => params.credentials.values[envName],
  };

  return descriptor.create(sanitizedOptions, deps);
}

/**
 * Instantiate the server-controlled OpenAI-compatible query expander using
 * strictly enforced origin, credential, and model allowlists.
 */
export function instantiateGatewayQueryExpander(params: {
  config: GatewayRuntimeConfig;
  model: string;
  credentials: ProviderCredentials;
  fetchImpl: typeof fetch;
}) {
  const policy = params.config.llmPolicy;
  if (!policy || !policy.enabled) {
    throw new Error("LLM query expansion is disabled.");
  }
  if (!policy.allowedModels.includes(params.model)) {
    throw new TypeError("Requested model is not in the server allowlist.");
  }
  const origin = new URL(policy.baseUrl).origin;
  return createOpenAICompatibleQueryExpander(
    {
      id: "openai-compatible",
      baseUrl: policy.baseUrl,
      credentialEnvVar: "OPENAI_API_KEY",
      maxQueries: policy.maxQueries,
      maxTokens: policy.maxTokens,
    },
    {
      fetch: params.fetchImpl,
      resolveCredential: (envName) => params.credentials.values[envName],
      hostPolicy: {
        allowedBaseUrlOrigins: [origin],
        allowedCredentialEnvVars: ["OPENAI_API_KEY"],
      },
    },
  );
}

export function requiresUpstreamCredentials(
  providerId: string,
  options: Record<string, unknown> | undefined,
): boolean {
  if (providerId === "greenhouse" || providerId === "mock") return false;
  if (providerId === "jobspipe" && options?.sandbox === true) return false;
  return true;
}
