import {
  executionProfileSchema,
  executionProfiles,
  type ExecutionProfile,
} from "@workspace/core";
import { AgentRuntimeError } from "./config.js";
import type { AgentHostBounds } from "./limits.js";
import {
  resolveProviderEligibility,
  selectAutomaticProviders,
} from "./provider-eligibility.js";
import { mergeProviderOptions } from "./provider-eligibility.js";
import type {
  AgentSearchInput,
  ExecutionMode,
  ListProvidersResult,
} from "./schemas.js";

export function boundExecutionProfiles(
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

export function assertProfileAuthorization(params: {
  readonly input: AgentSearchInput;
  readonly checkGateway: boolean;
  readonly executionMode: ExecutionMode;
  readonly gatewayCapabilitiesPresent: boolean;
}): void {
  if (!params.input.profile) {
    if (!params.input.providers?.length) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Select providers or a named execution profile.",
      });
    }
    return;
  }
  if (
    !params.checkGateway &&
    params.executionMode === "gateway" &&
    !params.gatewayCapabilitiesPresent
  ) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "Profile authorization requires Gateway capabilities.",
    });
  }
}

export function applyExecutionProfile(params: {
  readonly input: AgentSearchInput;
  readonly catalog: ListProvidersResult;
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
}): AgentSearchInput {
  const { input, catalog, executionMode, hostBounds } = params;
  if (!input.profile) {
    return { ...input, providers: input.providers };
  }
  const names =
    executionMode === "gateway"
      ? (catalog.allowedProfiles ?? [])
      : executionProfileSchema.options;
  const preset = boundExecutionProfiles(names, hostBounds).find(
    (profile) => profile.name === input.profile,
  );
  if (!preset) {
    throw new AgentRuntimeError({
      code: "AUTHORIZATION_FAILED",
      message: "Execution profile is unavailable for this principal.",
    });
  }
  const eligibility = resolveProviderEligibility({
    mode: executionMode,
    catalog: catalog.providers,
    mergedOptions: mergeProviderOptions(
      params.defaultProviderOptions,
      input.providerOptions,
    ),
    directEnv: params.directEnv,
    maxPageSize: hostBounds.maxProviderPageSize,
  });
  const automatic = selectAutomaticProviders(eligibility, preset.providers);
  const providers = input.providers ?? automatic;
  const knownIds = new Set(eligibility.map((entry) => entry.id));
  if (
    !providers.length ||
    providers.length > preset.providers ||
    providers.some((id) => !knownIds.has(id))
  ) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "Provider selection exceeds available profile coverage.",
    });
  }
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
        providerOptions[id] = {
          scopeStrategy: "per-scope",
          ...params.defaultProviderOptions?.[id],
          ...providerOptions[id],
        };
      }
    }
  }
  return {
    ...input,
    providers,
    execution,
    providerOptions,
    response: { projection: preset.projection, ...input.response },
  };
}
