import { findBuiltInProvider, builtInProviders } from "@workspace/providers";
import { createPlannerAdapter, findBlockedProvider } from "./assembly.js";
import type { ProviderConfigEntry } from "./assembly.js";
import { validateHostedProviderOptionCeilings } from "./limits.js";
import type { ExecutionMode, ProviderStatusEntry } from "./schemas.js";

export interface ProviderEligibility {
  readonly id: string;
  readonly hostAvailable: boolean;
  readonly authorized: boolean;
  readonly credentialsReady: boolean;
  readonly configurationReady: boolean;
  readonly optionsValid: boolean;
  readonly supportsSearch: boolean;
  readonly automatic: boolean;
}

export function mergeProviderOptions(
  defaults: Readonly<Record<string, Record<string, unknown>>> | undefined,
  inputOptions: Readonly<Record<string, Record<string, unknown>>> | undefined,
): Record<string, ProviderConfigEntry> {
  const merged: Record<string, ProviderConfigEntry> = {};
  for (const [id, opts] of Object.entries(defaults ?? {})) {
    merged[id] = { enabled: true, options: { ...opts } };
  }
  for (const [id, opts] of Object.entries(inputOptions ?? {})) {
    merged[id] = {
      enabled: true,
      options: { ...merged[id]?.options, ...opts },
    };
  }
  return merged;
}

function optionsAreValid(
  providerId: string,
  options: Record<string, unknown> | undefined,
  maxPageSize: number,
): boolean {
  const ceilingIssues = validateHostedProviderOptionCeilings(
    providerId,
    options,
    maxPageSize,
  );
  if (ceilingIssues.some((issue) => issue.severity === "error")) return false;
  try {
    createPlannerAdapter(providerId, options);
    return true;
  } catch {
    return false;
  }
}

function directCredentialsReady(
  providerId: string,
  options: Record<string, unknown> | undefined,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const descriptor = findBuiltInProvider(providerId);
  if (!descriptor) return false;
  const sandboxNoKey = providerId === "jobspipe" && options?.sandbox === true;
  const needsCredentials =
    descriptor.credentialEnvVars.length > 0 && !sandboxNoKey;
  if (!needsCredentials) return true;
  return descriptor.credentialEnvVars.some((name) => Boolean(env[name]));
}

function configurationReady(
  providerId: string,
  options: Record<string, unknown> | undefined,
  optionsValid: boolean,
): boolean {
  const descriptor = findBuiltInProvider(providerId);
  if (!descriptor) return false;
  if (!descriptor.requiresConfig) return optionsValid;
  return Boolean(options) && optionsValid;
}

export function resolveProviderEligibility(params: {
  readonly mode: ExecutionMode;
  readonly catalog: readonly ProviderStatusEntry[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly maxPageSize: number;
}): ProviderEligibility[] {
  const catalogById = new Map(params.catalog.map((entry) => [entry.id, entry]));
  const env = params.directEnv ?? {};

  return builtInProviders.map((descriptor) => {
    const catalog = catalogById.get(descriptor.id);
    const options = params.mergedOptions[descriptor.id]?.options;
    const optionsValid = optionsAreValid(
      descriptor.id,
      options,
      params.maxPageSize,
    );
    const supportsSearch = catalog
      ? catalog.operations.includes("search")
      : params.mode !== "gateway";
    const authorized =
      params.mode === "fixture"
        ? descriptor.id === "mock"
        : (catalog?.authorized ?? params.mode !== "gateway");
    const hostAvailable =
      params.mode === "fixture"
        ? descriptor.id === "mock"
        : params.mode === "gateway"
          ? Boolean(catalog?.available)
          : true;
    const credentialsReady =
      params.mode === "direct"
        ? directCredentialsReady(descriptor.id, options, env)
        : params.mode === "fixture"
          ? descriptor.id === "mock"
          : authorized && hostAvailable;
    const configReady = configurationReady(
      descriptor.id,
      options,
      optionsValid,
    );
    const automatic =
      !findBlockedProvider(descriptor.id) &&
      hostAvailable &&
      authorized &&
      credentialsReady &&
      configReady &&
      supportsSearch &&
      optionsValid;

    return {
      id: descriptor.id,
      hostAvailable,
      authorized,
      credentialsReady,
      configurationReady: configReady,
      optionsValid,
      supportsSearch,
      automatic,
    };
  });
}

export function selectAutomaticProviders(
  eligibility: readonly ProviderEligibility[],
  limit: number,
): string[] {
  return eligibility
    .filter((entry) => entry.automatic)
    .map((entry) => entry.id)
    .slice(0, Math.max(0, limit));
}
