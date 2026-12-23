import { describeProviderFilterCapabilities } from "@workspace/core";
import {
  redactSecretText,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { builtInProviders } from "@workspace/providers";
import { BLOCKED_PROVIDERS } from "./assembly.js";
import type { AgentHostBounds } from "./limits.js";
import { computeEffectiveProviderMaxTimeouts } from "./operation-context.js";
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

function buildListProvidersSummary(
  providers: readonly ProviderStatusEntry[],
): ListProvidersSummary {
  const summary: ListProvidersSummary = {
    selectableSearchProviders: [],
    requiresConfigProviders: [],
    unauthorizedProviders: [],
    disabledProviders: [],
    blockedProviders: [],
  };
  for (const entry of providers) {
    if (entry.status === "available" && entry.operations.includes("search")) {
      summary.selectableSearchProviders.push(entry.id);
    } else if (entry.status === "requires-config") {
      summary.requiresConfigProviders.push(entry.id);
    } else if (entry.status === "unauthorized") {
      summary.unauthorizedProviders.push(entry.id);
    } else if (entry.status === "disabled") {
      summary.disabledProviders.push(entry.id);
    } else if (entry.status === "blocked") {
      summary.blockedProviders.push(entry.id);
    }
  }
  return summary;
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

type ProviderCapability = CapabilitiesResponse["providers"][number];

function buildGatewayProviderEntry(
  descriptor: (typeof builtInProviders)[number],
  cap: ProviderCapability | undefined,
  opts: {
    readonly hasDefaultConfig: boolean;
    readonly providerTimeoutMs: number | undefined;
    readonly secrets: readonly string[];
  },
): ProviderStatusEntry {
  const effectiveCapabilities = cap?.capabilities ?? descriptor.capabilities;
  const filterModes = describeProviderFilterCapabilities(effectiveCapabilities);
  if (!cap || !cap.operations.includes("search")) {
    const isFixture = descriptor.fixture ?? false;
    return {
      id: descriptor.id,
      ...(descriptor.optionNames
        ? { optionNames: descriptor.optionNames }
        : {}),
      category: descriptor.category,
      status: "unauthorized",
      reasonCode: "principal-unauthorized",
      supported: true,
      authorized: false,
      configured: opts.hasDefaultConfig,
      available: false,
      requiresConfig: descriptor.requiresConfig,
      fixture: isFixture,
      operations: cap ? [...cap.operations] : [],
      capabilities: effectiveCapabilities,
      filterModes,
      reason: isFixture
        ? "Testing-only fixture provider; intentionally disabled and unauthorized for production Gateway principals."
        : "Not authorized to search for the current principal on this Gateway.",
    };
  }
  const requiresAdditionalConfig = cap.requiresConfig && !opts.hasDefaultConfig;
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
  const reason = cap.unavailableReason
    ? redactSecretText(cap.unavailableReason, opts.secrets)
    : requiresAdditionalConfig
      ? `Provide providerOptions.${descriptor.id} (e.g., public board tokens) per request.`
      : undefined;
  return {
    id: descriptor.id,
    ...(descriptor.optionNames ? { optionNames: descriptor.optionNames } : {}),
    category: cap.category,
    status,
    reasonCode,
    supported: true,
    authorized: true,
    configured: !cap.requiresConfig || opts.hasDefaultConfig,
    available: cap.available,
    requiresConfig: cap.requiresConfig,
    fixture: cap.fixture,
    operations: [...cap.operations],
    capabilities: effectiveCapabilities,
    filterModes,
    ...(opts.providerTimeoutMs !== undefined
      ? { maxTimeoutMs: opts.providerTimeoutMs }
      : {}),
    quotaUnits: cap.quotaUnits,
    ...(reason ? { reason } : {}),
  };
}

function buildGatewayLlmEntry(
  llmCap: ProviderCapability,
  secrets: readonly string[],
): ProviderStatusEntry {
  const canExpand = llmCap.operations.includes("expand");
  return {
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
  };
}

export interface BuildListProvidersParams {
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly includeUnsupported: boolean;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly gatewayCapabilities?: CapabilitiesResponse;
  readonly secrets: readonly string[];
}

function buildGatewayList(
  params: BuildListProvidersParams,
): ListProvidersResult {
  const capabilities = params.gatewayCapabilities!;
  const effectiveMaxTimeoutMs = Math.min(
    params.hostBounds.maxTimeoutMs,
    capabilities.limits.maxTimeoutMs,
  );
  const effectiveProviderMaxTimeouts = computeEffectiveProviderMaxTimeouts(
    params.hostBounds,
    capabilities,
  );
  const capMap = new Map(capabilities.providers.map((p) => [p.id, p]));
  const providers = builtInProviders.map((descriptor) =>
    buildGatewayProviderEntry(descriptor, capMap.get(descriptor.id), {
      hasDefaultConfig: Boolean(params.defaultProviderOptions?.[descriptor.id]),
      providerTimeoutMs: effectiveProviderMaxTimeouts[descriptor.id],
      secrets: params.secrets,
    }),
  );
  const llmCap = capMap.get("openai-compatible");
  if (llmCap) {
    providers.push(buildGatewayLlmEntry(llmCap, params.secrets));
  }
  appendBlockedProviders(providers, params.includeUnsupported);
  return listProvidersResultSchema.parse({
    schemaVersion: AGENT_SCHEMA_VERSION,
    executionMode: "gateway",
    principalId: capabilities.principalId,
    allowedProfiles: capabilities.allowedProfiles ?? [],
    summary: buildListProvidersSummary(providers),
    providers,
    limits: {
      maxProviders: params.hostBounds.maxProviders,
      maxPageSize: Math.min(
        params.hostBounds.maxProviderPageSize,
        capabilities.limits.maxPageSize,
      ),
      maxTimeoutMs: effectiveMaxTimeoutMs,
      ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
        ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
        : {}),
      maxRequestBudget: params.hostBounds.maxRequestBudget,
      maxTotalRequestBudget: params.hostBounds.maxTotalRequestBudget,
    },
  });
}

function buildFixtureList(
  params: BuildListProvidersParams,
): ListProvidersResult {
  const providers: ProviderStatusEntry[] = builtInProviders.map(
    (descriptor) => {
      const isMock = descriptor.id === "mock";
      return {
        id: descriptor.id,
        ...(descriptor.optionNames
          ? { optionNames: descriptor.optionNames }
          : {}),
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

function buildDirectList(
  params: BuildListProvidersParams,
): ListProvidersResult {
  const env = params.directEnv ?? {};
  const effectiveProviderMaxTimeouts = computeEffectiveProviderMaxTimeouts(
    params.hostBounds,
  );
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
      const reason = sanitizeDirectReason(
        descriptor.id,
        !hasConfig,
        hasCredentials,
      );
      const providerTimeoutMs = effectiveProviderMaxTimeouts[descriptor.id];
      return {
        id: descriptor.id,
        ...(descriptor.optionNames
          ? { optionNames: descriptor.optionNames }
          : {}),
        category: descriptor.category,
        status: available ? "available" : "requires-config",
        reasonCode: available
          ? "ready"
          : !hasConfig
            ? "requires-config"
            : "missing-credentials",
        supported: true,
        authorized: true,
        configured: available,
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
    executionMode: "direct",
    summary: buildListProvidersSummary(providers),
    providers,
    limits: {
      maxProviders: params.hostBounds.maxProviders,
      maxPageSize: params.hostBounds.maxProviderPageSize,
      maxTimeoutMs: params.hostBounds.maxTimeoutMs,
      ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
        ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
        : {}),
      maxRequestBudget: params.hostBounds.maxRequestBudget,
      maxTotalRequestBudget: params.hostBounds.maxTotalRequestBudget,
    },
  });
}

export function buildListProvidersResult(
  params: BuildListProvidersParams,
): ListProvidersResult {
  if (params.executionMode === "gateway") return buildGatewayList(params);
  if (params.executionMode === "fixture") return buildFixtureList(params);
  return buildDirectList(params);
}
