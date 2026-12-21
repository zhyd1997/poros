import {
  executionProfiles,
  executionProfileSchema,
  type ExecutionProfile,
} from "@workspace/core";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  isGatewayContractCompatible,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { buildListProvidersResult } from "./catalog-builder.js";
import { AgentRuntimeError } from "./config.js";
import {
  evaluateProviderEligibility,
  mergeEffectiveProviderOptions,
  type ProviderEligibilityEntry,
} from "./eligibility.js";
import type { AgentHostBounds } from "./limits.js";
import type { OperationContext } from "./operation-context.js";
import type { AgentSearchInput, ExecutionMode } from "./schemas.js";

export function buildProfilePresets(
  names: readonly ExecutionProfile[],
  hostBounds: AgentHostBounds,
) {
  return names.map((name) => {
    const preset = executionProfiles[name];
    return {
      ...preset,
      name,
      providers: Math.min(preset.providers, hostBounds.maxProviders),
      totalRequestBudget: Math.min(
        preset.totalRequestBudget,
        hostBounds.maxTotalRequestBudget,
      ),
      retries: Math.min(preset.retries, hostBounds.maxRetries),
      maxResults: Math.min(preset.maxResults, hostBounds.maxResults),
    };
  });
}

export interface ResolveProfileParams {
  readonly input: AgentSearchInput;
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly checkGateway: boolean;
  readonly op: OperationContext;
}

function selectProvidersForProfile(
  input: AgentSearchInput,
  eligibility: readonly ProviderEligibilityEntry[],
  maxProviders: number,
): string[] {
  if (input.providers === undefined) {
    const auto = eligibility
      .filter((entry) => entry.eligibleForAutoSelection)
      .map((entry) => entry.id)
      .slice(0, maxProviders);
    if (!auto.length) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Provider selection exceeds available profile coverage.",
      });
    }
    return auto;
  }
  const uniqueExplicit = [...new Set(input.providers)];
  if (!uniqueExplicit.length || uniqueExplicit.length > maxProviders) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "Provider selection exceeds available profile coverage.",
    });
  }
  const byId = new Map(eligibility.map((entry) => [entry.id, entry]));
  for (const id of uniqueExplicit) {
    const entry = byId.get(id);
    if (entry && !entry.eligibleForExplicitProfile) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Provider selection exceeds available profile coverage.",
      });
    }
  }
  return uniqueExplicit;
}

function assertCompatibleProfileContract(
  gatewayCaps: CapabilitiesResponse | undefined,
): void {
  if (!gatewayCaps) return;
  const compat = isGatewayContractCompatible({
    clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
    serverContractVersion: gatewayCaps.contractVersion,
  });
  if (!compat.compatible) {
    throw new AgentRuntimeError({
      code: "PROTOCOL_INCOMPATIBLE",
      message:
        compat.reason ??
        "Poros client is incompatible with the Gateway contract version.",
      status: 409,
    });
  }
}

function buildProfileOverrides(
  input: AgentSearchInput,
  preset: ReturnType<typeof buildProfilePresets>[number],
  providers: readonly string[],
  effectiveOptions: Readonly<Record<string, Record<string, unknown>>>,
) {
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
  ) {
    throw new AgentRuntimeError({
      code: "LIMIT_EXCEEDED",
      message: "Requested execution exceeds the selected profile.",
    });
  }
  const providerOptions = { ...input.providerOptions };
  if (input.profile === "deep") {
    for (const id of providers) {
      if (id === "exa" || id === "firecrawl") {
        providerOptions[id] = { ...effectiveOptions[id] };
      }
    }
  }
  return {
    ...input,
    providers: [...providers],
    execution,
    providerOptions,
    response: { projection: preset.projection, ...input.response },
  };
}

export async function resolveExecutionProfile(
  params: ResolveProfileParams,
): Promise<AgentSearchInput & { providers: string[] }> {
  const { input, executionMode, hostBounds, op } = params;
  if (!input.profile) {
    if (!input.providers?.length) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Select providers or a named execution profile.",
      });
    }
    return { ...input, providers: input.providers };
  }
  if (
    !params.checkGateway &&
    executionMode === "gateway" &&
    !op.callContext?.gatewayCapabilities
  ) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "Profile authorization requires Gateway capabilities.",
    });
  }
  const gatewayCaps: CapabilitiesResponse | undefined =
    executionMode === "gateway" ? await op.getCapabilities() : undefined;
  assertCompatibleProfileContract(gatewayCaps);
  const catalog = buildListProvidersResult({
    executionMode,
    hostBounds,
    includeUnsupported: false,
    defaultProviderOptions: params.defaultProviderOptions,
    directEnv: params.directEnv,
    gatewayCapabilities: gatewayCaps,
    secrets: op.secrets,
  });
  const allowedNames =
    executionMode === "gateway"
      ? (catalog.allowedProfiles ?? [])
      : executionProfileSchema.options;
  const preset = buildProfilePresets(allowedNames, hostBounds).find(
    (p) => p.name === input.profile,
  );
  if (!preset) {
    throw new AgentRuntimeError({
      code: "AUTHORIZATION_FAILED",
      message: "Execution profile is unavailable for this principal.",
    });
  }
  const effectiveOptions = mergeEffectiveProviderOptions({
    profile: input.profile,
    defaultProviderOptions: params.defaultProviderOptions,
    callerProviderOptions: input.providerOptions,
  });
  const eligibility = evaluateProviderEligibility({
    executionMode,
    directEnv: params.directEnv,
    gatewayCapabilities: gatewayCaps,
    effectiveMaxPageSize: catalog.limits.maxPageSize,
    effectiveOptions,
  });
  const providers = selectProvidersForProfile(
    input,
    eligibility,
    preset.providers,
  );
  return buildProfileOverrides(input, preset, providers, effectiveOptions);
}
