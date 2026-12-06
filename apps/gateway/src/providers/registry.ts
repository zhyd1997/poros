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
): GatewayProviderCapability | null {
  const permittedOps = entry.operations.filter((op) =>
    allowedOperations.includes(op),
  );
  if (permittedOps.length === 0) {
    return null;
  }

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

const MAX_PROVIDER_SOURCES_OPTION = 20;
const MAX_THEIRSTACK_COUNTRY_CODES = 50;
const MAX_PAGE_CURSOR_NUMBER = 10_000;
const CONTROL_CHAR_PATTERN = /\p{Cc}/u;

const VALID_WEB_DISCOVERY_SCOPES = new Set([
  "ats",
  "career-sites",
  "job-boards",
  "community",
  "open-source",
  "web",
  "custom",
]);

function enforceProviderOptionBounds(
  providerId: string,
  options: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!options) return undefined;
  const sanitized = { ...options };

  if (providerId === "greenhouse") {
    if (
      Array.isArray(sanitized.boards) &&
      sanitized.boards.length > GATEWAY_LIMITS.maxGreenhouseBoards
    ) {
      throw new TypeError(
        `Greenhouse boards option exceeds maximum limit (${GATEWAY_LIMITS.maxGreenhouseBoards}).`,
      );
    }
  }

  if (providerId === "jobo" || providerId === "jobspipe") {
    if (
      Array.isArray(sanitized.sources) &&
      sanitized.sources.length > MAX_PROVIDER_SOURCES_OPTION
    ) {
      throw new TypeError(
        `Provider sources option exceeds maximum limit (${MAX_PROVIDER_SOURCES_OPTION}).`,
      );
    }
  }

  if (providerId === "theirstack") {
    if (
      Array.isArray(sanitized.countryCodes) &&
      sanitized.countryCodes.length > MAX_THEIRSTACK_COUNTRY_CODES
    ) {
      throw new TypeError(
        `TheirStack countryCodes option exceeds maximum limit (${MAX_THEIRSTACK_COUNTRY_CODES}).`,
      );
    }
  }

  if (providerId === "mock") {
    if (
      typeof sanitized.pageSize === "number" &&
      sanitized.pageSize > HOSTED_EXECUTION_BOUNDS.maxProviderPageSize
    ) {
      throw new TypeError("Mock pageSize exceeds hosted page size limit.");
    }
  }

  if (
    (providerId === "exa" || providerId === "firecrawl") &&
    typeof sanitized.maxResultsPerQuery === "number" &&
    sanitized.maxResultsPerQuery > HOSTED_EXECUTION_BOUNDS.maxProviderPageSize
  ) {
    sanitized.maxResultsPerQuery = HOSTED_EXECUTION_BOUNDS.maxProviderPageSize;
  }

  return sanitized;
}

/**
 * Validate provider options, pagination cursor, and execution unit against
 * strict provider-specific rules BEFORE secret resolution or quota reservation.
 */
export function validateGatewaySearchInput(params: {
  providerId: string;
  input: {
    readonly cursor: string | null;
    readonly limit: number;
    readonly unit?: { readonly id: string; readonly group?: string };
    readonly options?: Record<string, unknown>;
  };
  fetchImpl: typeof fetch;
  now: () => Date;
}): void {
  // 1. Validate provider-specific option schema + hosted ceilings via strict adapter factory.
  const adapter = instantiateGatewaySearchProvider({
    providerId: params.providerId,
    options: params.input.options,
    credentials: { kind: "none", values: {} },
    fetchImpl: params.fetchImpl,
    now: params.now,
  });

  // 2. Validate pagination cursor per provider constraints.
  const cursor = params.input.cursor;
  if (cursor !== null) {
    if (CONTROL_CHAR_PATTERN.test(cursor)) {
      throw new TypeError("Pagination cursor contains invalid characters.");
    }
    if (!adapter.capabilities.pagination) {
      throw new TypeError("Provider does not support pagination cursors.");
    }
    if (params.providerId === "greenhouse") {
      const boards = Array.isArray(params.input.options?.boards)
        ? (params.input.options.boards as string[])
        : [];
      const [token, after, extra] = cursor.split(":");
      if (extra !== undefined || !token || !boards.includes(token)) {
        throw new TypeError("Invalid Greenhouse pagination cursor.");
      }
      if (after !== undefined) {
        const afterId = Number(after);
        if (
          !Number.isSafeInteger(afterId) ||
          afterId <= 0 ||
          cursor !== `${token}:${afterId}`
        ) {
          throw new TypeError("Invalid Greenhouse pagination cursor.");
        }
      }
    } else if (params.providerId === "jobo") {
      const pageNum = Number(cursor);
      if (
        !Number.isSafeInteger(pageNum) ||
        pageNum < 1 ||
        pageNum > MAX_PAGE_CURSOR_NUMBER ||
        String(pageNum) !== cursor
      ) {
        throw new TypeError("Invalid Jobo pagination cursor.");
      }
    } else if (
      params.providerId === "theirstack" ||
      params.providerId === "mock"
    ) {
      const pageNum = Number(cursor);
      if (
        !Number.isSafeInteger(pageNum) ||
        pageNum < 0 ||
        pageNum > MAX_PAGE_CURSOR_NUMBER ||
        String(pageNum) !== cursor
      ) {
        throw new TypeError("Invalid numeric pagination cursor.");
      }
    }
  }

  // 3. Validate execution unit scope constraints so units cannot bypass provider scope config.
  const unit = params.input.unit;
  if (unit?.group !== undefined) {
    if (params.providerId !== "exa" && params.providerId !== "firecrawl") {
      throw new TypeError(
        "Execution unit groups are not supported by this provider.",
      );
    }
    if (!VALID_WEB_DISCOVERY_SCOPES.has(unit.group)) {
      throw new TypeError("Invalid web discovery execution unit scope.");
    }
    const configuredScopes = Array.isArray(params.input.options?.scopes)
      ? (params.input.options.scopes as string[])
      : undefined;
    if (configuredScopes && !configuredScopes.includes(unit.group)) {
      throw new TypeError(
        "Execution unit scope is not permitted by configured provider scopes.",
      );
    }
  }
}

/**
 * Compute conservative authoritative quota units for one Gateway execution.
 * Accounts for documented provider-specific cost-amplifying options so clients
 * cannot multiply upstream provider spend for a single quota unit.
 */
export function resolveExecutionQuotaUnits(params: {
  config: GatewayRuntimeConfig;
  providerId: string;
  operation: GatewayOperation;
  options?: Record<string, unknown>;
  limit?: number;
}): number {
  const baseUnits = quotaUnitsForOperation(params.config, params.operation);
  if (params.operation !== "search") {
    return baseUnits;
  }
  if (params.providerId === "exa") {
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

  const sanitizedOptions = enforceProviderOptionBounds(
    params.providerId,
    params.options,
  );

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
