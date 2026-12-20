import { describeProviderFilterCapabilities } from "@workspace/core";
import {
  redactSecretText,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { builtInProviders } from "@workspace/providers";
import { BLOCKED_PROVIDERS } from "./assembly.js";
import type { AgentHostBounds } from "./limits.js";
import {
  AGENT_SCHEMA_VERSION,
  listProvidersResultSchema,
  type ExecutionMode,
  type ListProvidersResult,
  type ListProvidersSummary,
  type ProviderReasonCode,
  type ProviderStatusEntry,
} from "./schemas.js";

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

export function buildListProvidersSummary(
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

function appendBlockedProviders(
  providers: ProviderStatusEntry[],
  includeUnsupported: boolean,
): void {
  if (!includeUnsupported) return;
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

export function buildGatewayProviderCatalog(params: {
  readonly capabilities: CapabilitiesResponse;
  readonly hostBounds: AgentHostBounds;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly includeUnsupported: boolean;
  readonly secrets: readonly string[];
  readonly effectiveProviderMaxTimeouts: Record<string, number>;
}): ListProvidersResult {
  const {
    capabilities,
    hostBounds,
    defaultProviderOptions,
    includeUnsupported,
    secrets,
    effectiveProviderMaxTimeouts,
  } = params;
  const effectiveMaxTimeoutMs = Math.min(
    hostBounds.maxTimeoutMs,
    capabilities.limits.maxTimeoutMs,
  );
  const capMap = new Map(capabilities.providers.map((p) => [p.id, p]));
  const providers: ProviderStatusEntry[] = [];

  for (const descriptor of builtInProviders) {
    const cap = capMap.get(descriptor.id);
    const hasDefaultConfig = Boolean(defaultProviderOptions?.[descriptor.id]);
    const effectiveCapabilities = cap?.capabilities ?? descriptor.capabilities;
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

    const requiresAdditionalConfig = cap.requiresConfig && !hasDefaultConfig;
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

  appendBlockedProviders(providers, includeUnsupported);

  return listProvidersResultSchema.parse({
    schemaVersion: AGENT_SCHEMA_VERSION,
    executionMode: "gateway",
    principalId: capabilities.principalId,
    allowedProfiles: capabilities.allowedProfiles ?? [],
    summary: buildListProvidersSummary(providers),
    providers,
    limits: {
      maxProviders: hostBounds.maxProviders,
      maxPageSize: Math.min(
        hostBounds.maxProviderPageSize,
        capabilities.limits.maxPageSize,
      ),
      maxTimeoutMs: effectiveMaxTimeoutMs,
      ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
        ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
        : {}),
      maxRequestBudget: hostBounds.maxRequestBudget,
      maxTotalRequestBudget: hostBounds.maxTotalRequestBudget,
    },
  });
}

export function buildFixtureProviderCatalog(params: {
  readonly hostBounds: AgentHostBounds;
  readonly includeUnsupported: boolean;
}): ListProvidersResult {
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
  appendBlockedProviders(providers, params.includeUnsupported);
  return listProvidersResultSchema.parse({
    schemaVersion: AGENT_SCHEMA_VERSION,
    executionMode: "fixture",
    summary: buildListProvidersSummary(providers),
    providers,
    limits: {
      maxProviders: params.hostBounds.maxProviders,
      maxPageSize: params.hostBounds.maxProviderPageSize,
      maxTimeoutMs: params.hostBounds.maxTimeoutMs,
      maxRequestBudget: params.hostBounds.maxRequestBudget,
      maxTotalRequestBudget: params.hostBounds.maxTotalRequestBudget,
    },
  });
}

export function buildDirectProviderCatalog(params: {
  readonly hostBounds: AgentHostBounds;
  readonly includeUnsupported: boolean;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly effectiveProviderMaxTimeouts: Record<string, number>;
}): ListProvidersResult {
  const env = params.directEnv ?? {};
  const providers: ProviderStatusEntry[] = builtInProviders.map(
    (descriptor) => {
      const defaultOpts = params.defaultProviderOptions?.[descriptor.id];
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
      const providerTimeoutMs =
        params.effectiveProviderMaxTimeouts[descriptor.id];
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
  appendBlockedProviders(providers, params.includeUnsupported);
  return listProvidersResultSchema.parse({
    schemaVersion: AGENT_SCHEMA_VERSION,
    executionMode: "direct" satisfies ExecutionMode,
    summary: buildListProvidersSummary(providers),
    providers,
    limits: {
      maxProviders: params.hostBounds.maxProviders,
      maxPageSize: params.hostBounds.maxProviderPageSize,
      maxTimeoutMs: params.hostBounds.maxTimeoutMs,
      ...(Object.keys(params.effectiveProviderMaxTimeouts).length > 0
        ? { providerMaxTimeoutMs: params.effectiveProviderMaxTimeouts }
        : {}),
      maxRequestBudget: params.hostBounds.maxRequestBudget,
      maxTotalRequestBudget: params.hostBounds.maxTotalRequestBudget,
    },
  });
}
