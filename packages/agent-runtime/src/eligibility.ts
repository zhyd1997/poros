import type { ExecutionProfile, SearchProvider } from "@workspace/core";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import {
  builtInProviders,
  type ProviderDescriptor,
} from "@workspace/providers";
import { createPlannerAdapter } from "./assembly.js";
import { validateHostedProviderOptionCeilings } from "./limits.js";
import type { ExecutionMode, ValidationIssue } from "./schemas.js";

export interface ProviderEligibilityEntry {
  readonly id: string;
  readonly hostAvailable: boolean;
  readonly authorized: boolean;
  readonly supportsSearch: boolean;
  readonly credentialsReady: boolean;
  readonly configReady: boolean;
  readonly eligibleForAutoSelection: boolean;
  readonly eligibleForExplicitProfile: boolean;
  readonly effectiveOptions?: Record<string, unknown>;
  readonly ceilingIssues: readonly ValidationIssue[];
  readonly adapterError?: string;
  readonly plannerAdapter?: SearchProvider;
}

export interface MergeOptionsParams {
  readonly profile?: ExecutionProfile;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly callerProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
}

/**
 * Compute effective per-provider options in strict precedence order:
 *   1. Profile defaults (`deep` -> `scopeStrategy: "per-scope"` on exa/firecrawl)
 *   2. Host defaults (`defaultProviderOptions`)
 *   3. Caller options (`providerOptions`)
 */
export function mergeEffectiveProviderOptions(
  params: MergeOptionsParams,
): Record<string, Record<string, unknown>> {
  const { profile, defaultProviderOptions, callerProviderOptions } = params;
  const ids = new Set<string>([
    ...Object.keys(defaultProviderOptions ?? {}),
    ...Object.keys(callerProviderOptions ?? {}),
  ]);
  if (profile === "deep") {
    ids.add("exa");
    ids.add("firecrawl");
  }
  const merged: Record<string, Record<string, unknown>> = {};
  for (const id of ids) {
    const profileDefault =
      profile === "deep" && (id === "exa" || id === "firecrawl")
        ? { scopeStrategy: "per-scope" }
        : undefined;
    const hostDefault = defaultProviderOptions?.[id];
    const callerOpts = callerProviderOptions?.[id];
    merged[id] = {
      ...profileDefault,
      ...hostDefault,
      ...callerOpts,
    };
  }
  return merged;
}

function isDirectCredentialReady(
  descriptor: ProviderDescriptor,
  effectiveOptions: Record<string, unknown> | undefined,
  directEnv: Readonly<Record<string, string | undefined>>,
): boolean {
  const sandboxNoKey =
    (descriptor.id === "jobspipe" || descriptor.id === "thejobsapi") &&
    effectiveOptions?.sandbox === true;
  if (sandboxNoKey || descriptor.credentialEnvVars.length === 0) {
    return true;
  }
  return descriptor.credentialEnvVars.some((name) => Boolean(directEnv[name]));
}

function validateProviderConfiguration(
  providerId: string,
  effectiveOptions: Record<string, unknown> | undefined,
  maxPageSize: number,
): {
  readonly configReady: boolean;
  readonly ceilingIssues: ValidationIssue[];
  readonly adapterError?: string;
  readonly plannerAdapter?: SearchProvider;
} {
  const ceilingIssues = validateHostedProviderOptionCeilings(
    providerId,
    effectiveOptions,
    maxPageSize,
  );
  if (ceilingIssues.some((issue) => issue.severity === "error")) {
    return { configReady: false, ceilingIssues };
  }
  try {
    const plannerAdapter = createPlannerAdapter(providerId, effectiveOptions);
    return { configReady: true, ceilingIssues, plannerAdapter };
  } catch (error) {
    return {
      configReady: false,
      ceilingIssues,
      adapterError:
        error instanceof Error
          ? error.message
          : `Invalid options for '${providerId}'.`,
    };
  }
}

export interface EvaluateEligibilityParams {
  readonly executionMode: ExecutionMode;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly gatewayCapabilities?: CapabilitiesResponse;
  readonly effectiveMaxPageSize: number;
  readonly effectiveOptions: Readonly<Record<string, Record<string, unknown>>>;
}

/**
 * Resolve built-in provider eligibility in catalog order, separating host
 * availability, authorization, supported operations, Direct credentials, and
 * effective configuration readiness.
 */
export function evaluateProviderEligibility(
  params: EvaluateEligibilityParams,
): ProviderEligibilityEntry[] {
  const env = params.directEnv ?? {};
  const capMap = new Map(
    (params.gatewayCapabilities?.providers ?? []).map((p) => [p.id, p]),
  );

  return builtInProviders.map((descriptor) => {
    const id = descriptor.id;
    const effectiveOptions = params.effectiveOptions[id];
    const flags = resolveModeFlags(
      descriptor,
      params.executionMode,
      capMap.get(id),
      effectiveOptions,
      env,
    );
    const canInspectConfig =
      flags.hostAvailable &&
      flags.authorized &&
      flags.supportsSearch &&
      flags.credentialsReady;
    const configCheck = canInspectConfig
      ? validateProviderConfiguration(
          id,
          effectiveOptions,
          params.effectiveMaxPageSize,
        )
      : { configReady: false, ceilingIssues: [] };

    return {
      id,
      ...flags,
      configReady: configCheck.configReady,
      eligibleForAutoSelection: canInspectConfig && configCheck.configReady,
      eligibleForExplicitProfile: canInspectConfig,
      ...(effectiveOptions ? { effectiveOptions } : {}),
      ceilingIssues: configCheck.ceilingIssues,
      ...(configCheck.adapterError
        ? { adapterError: configCheck.adapterError }
        : {}),
      ...(configCheck.plannerAdapter
        ? { plannerAdapter: configCheck.plannerAdapter }
        : {}),
    };
  });
}

function resolveModeFlags(
  descriptor: ProviderDescriptor,
  mode: ExecutionMode,
  cap: CapabilitiesResponse["providers"][number] | undefined,
  effectiveOptions: Record<string, unknown> | undefined,
  env: Readonly<Record<string, string | undefined>>,
) {
  if (mode === "fixture") {
    const isMock = descriptor.id === "mock";
    return {
      hostAvailable: isMock,
      authorized: isMock,
      supportsSearch: isMock,
      credentialsReady: isMock,
    };
  }
  if (mode === "gateway") {
    const authorized = Boolean(cap && cap.operations.includes("search"));
    return {
      hostAvailable: Boolean(cap?.available),
      authorized,
      supportsSearch: authorized,
      credentialsReady: true,
    };
  }
  return {
    hostAvailable: true,
    authorized: true,
    supportsSearch: true,
    credentialsReady: isDirectCredentialReady(
      descriptor,
      effectiveOptions,
      env,
    ),
  };
}
