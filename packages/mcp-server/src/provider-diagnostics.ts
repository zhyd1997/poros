import type { ProjectedSearchResult } from "@workspace/agent-runtime";

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const STOP_REASONS = new Set([
  "exhausted",
  "budget",
  "candidate-limit",
  "unauthorized",
  "timeout",
  "deadline",
  "cancelled",
  "error",
  "repeated-cursor",
]);
const PROVIDER_STATUSES = new Set(["complete", "partial", "skipped", "failed"]);
const SEARCH_ERROR_CODES = new Set([
  "invalid-response",
  "unauthorized",
  "rate-limited",
  "timeout",
  "cancelled",
  "unavailable",
  "invalid-request",
]);
const ABNORMAL_ERROR_CODES = new Set([
  "invalid-response",
  "unauthorized",
  "rate-limited",
  "timeout",
  "unavailable",
  "invalid-request",
]);
const ABNORMAL_STOP_REASONS = new Set([
  "timeout",
  "deadline",
  "error",
  "repeated-cursor",
  "unauthorized",
]);
const MAX_PROVIDER_ERROR_CODES = 8;

export interface SearchProviderDiagnostic {
  readonly provider: string;
  readonly providerStatus: "complete" | "partial" | "skipped" | "failed";
  readonly stopReason: string;
  readonly latencyMs: number;
  readonly timeoutMs?: number;
  readonly attempts: number;
  readonly retrieved: number;
  readonly valid: number;
  readonly requests?: number;
  readonly retries?: number;
  readonly errorCodes?: readonly string[];
}

export function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function safeProviderId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return PROVIDER_ID_PATTERN.test(value) ? value : undefined;
}

function collectProviderErrorCodes(
  errors: ProjectedSearchResult["errors"],
): Map<string, string[]> {
  const byProvider = new Map<string, string[]>();
  for (const error of errors) {
    if (
      error.stage === "query-expansion" ||
      error.stage === "publication-verification"
    ) {
      continue;
    }
    const providerId = safeProviderId(error.provider);
    if (!providerId || !SEARCH_ERROR_CODES.has(error.code)) continue;
    const current = byProvider.get(providerId) ?? [];
    if (
      !current.includes(error.code) &&
      current.length < MAX_PROVIDER_ERROR_CODES
    ) {
      current.push(error.code);
      byProvider.set(providerId, current);
    }
  }
  return byProvider;
}

export function isAbnormalProvider(
  provider: SearchProviderDiagnostic,
): boolean {
  if (provider.providerStatus === "failed") return true;
  if (ABNORMAL_STOP_REASONS.has(provider.stopReason)) return true;
  return (provider.errorCodes ?? []).some((code) =>
    ABNORMAL_ERROR_CODES.has(code),
  );
}

function projectProviderDiagnostic(
  provider: ProjectedSearchResult["metadata"]["providers"][number],
  errorCodes: readonly string[] | undefined,
): SearchProviderDiagnostic | undefined {
  const id = safeProviderId(provider.provider);
  if (!id) return undefined;
  if (!PROVIDER_STATUSES.has(provider.status)) return undefined;
  if (!STOP_REASONS.has(provider.stopReason)) return undefined;
  const latencyMs = finiteNonNegativeInt(provider.latencyMs);
  const attempts = finiteNonNegativeInt(provider.attempts);
  const retrieved = finiteNonNegativeInt(provider.retrieved);
  const valid = finiteNonNegativeInt(provider.valid);
  if (
    latencyMs === undefined ||
    attempts === undefined ||
    retrieved === undefined ||
    valid === undefined
  ) {
    return undefined;
  }
  return {
    provider: id,
    providerStatus: provider.status,
    stopReason: provider.stopReason,
    latencyMs,
    attempts,
    retrieved,
    valid,
    ...(finiteNonNegativeInt(provider.timeoutMs) !== undefined
      ? { timeoutMs: finiteNonNegativeInt(provider.timeoutMs) }
      : {}),
    ...(finiteNonNegativeInt(provider.usage?.requests) !== undefined
      ? { requests: finiteNonNegativeInt(provider.usage.requests) }
      : {}),
    ...(finiteNonNegativeInt(provider.usage?.retries) !== undefined
      ? { retries: finiteNonNegativeInt(provider.usage.retries) }
      : {}),
    ...(errorCodes && errorCodes.length > 0 ? { errorCodes } : {}),
  };
}

function countProviderStatuses(
  providers: readonly SearchProviderDiagnostic[],
): {
  completedProviders: number;
  partialProviders: number;
  failedProviders: number;
  skippedProviders: number;
} {
  return {
    completedProviders: providers.filter(
      (entry) => entry.providerStatus === "complete",
    ).length,
    partialProviders: providers.filter(
      (entry) => entry.providerStatus === "partial",
    ).length,
    failedProviders: providers.filter(
      (entry) => entry.providerStatus === "failed",
    ).length,
    skippedProviders: providers.filter(
      (entry) => entry.providerStatus === "skipped",
    ).length,
  };
}

export function projectProviderDiagnostics(result: ProjectedSearchResult): {
  readonly providers: SearchProviderDiagnostic[];
  readonly completedProviders: number;
  readonly partialProviders: number;
  readonly failedProviders: number;
  readonly skippedProviders: number;
} {
  const errorCodesByProvider = collectProviderErrorCodes(result.errors);
  const providers = result.metadata.providers
    .map((provider) =>
      projectProviderDiagnostic(
        provider,
        errorCodesByProvider.get(provider.provider),
      ),
    )
    .filter((entry): entry is SearchProviderDiagnostic => entry !== undefined);
  return {
    providers,
    ...countProviderStatuses(providers),
  };
}
