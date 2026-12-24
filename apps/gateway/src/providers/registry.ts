import {
  GATEWAY_LIMITS,
  type GatewayOperation,
  type GatewayProviderCapability,
  type GatewayProviderCategory,
} from "@workspace/gateway-contracts";
import { createOpenAICompatibleQueryExpander } from "@workspace/llm";
import {
  builtInProviders,
  type ProviderDescriptor,
} from "@workspace/providers";
import {
  quotaUnitsForOperation,
  type GatewayRuntimeConfig,
} from "../config.js";
import type { ProviderCredentials } from "../credentials/resolver.js";

export {
  instantiateGatewaySearchProvider,
  validateGatewaySearchInput,
} from "./validation.js";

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
  // The Jobs API is direct-only. Its publisher restricts feed redistribution.
  const hosted = builtInProviders.filter(
    (provider) => provider.id !== "thejobsapi",
  );
  const entries: RegisteredGatewayProvider[] = hosted.map((descriptor) => {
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
  });
  entries.push({
    id: "hiringcafe",
    category: "job-search",
    operations: ["search"],
    available: false,
    unavailableReason:
      "HiringCafe has no standalone commercial REST API and remains deferred.",
    expensive: false,
  });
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
): GatewayProviderCapability | null {
  const permittedOps = entry.operations.filter((op) =>
    allowedOperations.includes(op),
  );
  if (permittedOps.length === 0) return null;

  const quotaUnits: Partial<Record<GatewayOperation, number>> = {};
  for (const op of permittedOps) {
    quotaUnits[op] = quotaUnitsForOperation(config, op);
  }
  return {
    id: entry.id,
    category: entry.category,
    operations: permittedOps,
    ...(entry.descriptor && permittedOps.includes("search")
      ? { capabilities: entry.descriptor.capabilities }
      : {}),
    available: entry.available,
    ...(entry.unavailableReason
      ? { unavailableReason: entry.unavailableReason }
      : {}),
    requiresConfig: entry.descriptor?.requiresConfig ?? false,
    fixture: entry.descriptor?.fixture ?? false,
    quotaUnits,
    ...(entry.id === "openai-compatible" &&
    permittedOps.includes("expand") &&
    config.llmPolicy
      ? { allowedModels: [...config.llmPolicy.allowedModels] }
      : {}),
  };
}

export function resolveExecutionQuotaUnits(params: {
  config: GatewayRuntimeConfig;
  providerId: string;
  operation: GatewayOperation;
  options?: Record<string, unknown>;
  followUp?: import("@workspace/core").FollowUp;
  limit?: number;
}): number {
  const baseUnits = quotaUnitsForOperation(params.config, params.operation);
  if (params.operation !== "search") return baseUnits;
  if (params.providerId === "exa") {
    if (params.followUp) {
      const count = params.followUp.urls.length;
      if (params.followUp.kind === "discovery") {
        const config = params.options?.discovery as { subpages?: number };
        return baseUnits * count * (1 + (config.subpages ?? 4));
      }
      return baseUnits * (1 + count);
    }
    const searchType = params.options?.searchType;
    if (searchType === "deep") return baseUnits * 3;
    if (searchType === "deep-lite") return baseUnits * 2;
  }
  if (
    params.providerId === "firecrawl" &&
    params.options?.contentMode === "markdown"
  ) {
    const boundedLimit = Math.min(
      Math.max(1, params.limit ?? 25),
      GATEWAY_LIMITS.maxPageSize,
    );
    return baseUnits + Math.ceil(boundedLimit / 10);
  }
  return baseUnits;
}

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
