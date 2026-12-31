import {
  AgentRuntimeError,
  type AgentSearchInput,
  type ProjectedSearchResult,
} from "@workspace/agent-runtime";

const PROFILE_NAMES = new Set(["quick", "standard", "deep"]);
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
const SEARCH_STATUSES = new Set(["complete", "partial", "failed"]);
const ERROR_CODES = new Set([
  "INVALID_INPUT",
  "CONFIGURATION_ERROR",
  "LIMIT_EXCEEDED",
  "RESPONSE_TOO_LARGE",
  "AUTHENTICATION_FAILED",
  "AUTHORIZATION_FAILED",
  "PROTOCOL_INCOMPATIBLE",
  "RATE_LIMIT_EXCEEDED",
  "QUOTA_EXCEEDED",
  "GATEWAY_UNAVAILABLE",
  "REQUEST_CANCELLED",
  "REQUEST_TIMEOUT",
  "EXECUTION_FAILED",
]);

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

export interface SearchCompletionEvent {
  readonly outcome: "completed" | "failed";
  readonly durationMs: number;
  readonly profile?: "quick" | "standard" | "deep";
  readonly selectionMode?: "explicit";
  readonly searchStatus?: "complete" | "partial" | "failed";
  readonly executionId?: string;
  readonly providerCount?: number;
  readonly completedProviders?: number;
  readonly partialProviders?: number;
  readonly failedProviders?: number;
  readonly skippedProviders?: number;
  readonly retrieved?: number;
  readonly valid?: number;
  readonly unique?: number;
  readonly filteredOut?: number;
  readonly returned?: number;
  readonly upstreamRequests?: number;
  readonly retryCount?: number;
  readonly errorCount?: number;
  readonly errorCode?: string;
  readonly resultLimited?: boolean;
  readonly responseLimited?: boolean;
  readonly resultOmittedCount?: number;
  readonly responseOmittedCount?: number;
  readonly providers?: readonly SearchProviderDiagnostic[];
}

export type SearchCompletionObserver = (
  event: SearchCompletionEvent,
) => void | PromiseLike<void>;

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

function finiteNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.round(value);
}

function assignCount(
  target: Record<string, number>,
  key: string,
  value: unknown,
): void {
  const parsed = finiteNonNegativeInt(value);
  if (parsed !== undefined) target[key] = parsed;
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

function safeProviderId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return PROVIDER_ID_PATTERN.test(value) ? value : undefined;
}

export function projectSearchSelection(args: AgentSearchInput): {
  readonly profile?: "quick" | "standard" | "deep";
  readonly selectionMode?: "explicit";
} {
  if (typeof args.profile === "string" && PROFILE_NAMES.has(args.profile)) {
    return { profile: args.profile };
  }
  if (Array.isArray(args.providers) && args.providers.length > 0) {
    return { selectionMode: "explicit" };
  }
  return {};
}

export function projectSearchErrorCode(error: unknown): string {
  if (error instanceof AgentRuntimeError && ERROR_CODES.has(error.code)) {
    return error.code;
  }
  return "EXECUTION_FAILED";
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
  const diagnostic: SearchProviderDiagnostic = {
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
  return diagnostic;
}

export function projectSearchSuccessEvent(params: {
  readonly args: AgentSearchInput;
  readonly result: ProjectedSearchResult;
  readonly durationMs: number;
}): SearchCompletionEvent {
  const { args, result, durationMs } = params;
  const errorCodesByProvider = collectProviderErrorCodes(result.errors);
  const providers = result.metadata.providers
    .map((provider) =>
      projectProviderDiagnostic(
        provider,
        errorCodesByProvider.get(provider.provider),
      ),
    )
    .filter((entry): entry is SearchProviderDiagnostic => entry !== undefined);
  const statusCounts = countProviderStatuses(providers);
  const searchStatus = SEARCH_STATUSES.has(result.metadata.status)
    ? result.metadata.status
    : undefined;
  const counts: Record<string, number> = {};
  assignCount(counts, "retrieved", result.metadata.counts.retrieved);
  assignCount(counts, "valid", result.metadata.counts.valid);
  assignCount(counts, "unique", result.metadata.counts.unique);
  assignCount(counts, "filteredOut", result.metadata.counts.filteredOut);
  assignCount(counts, "returned", result.metadata.counts.returned);
  assignCount(counts, "upstreamRequests", result.metadata.usage.requests);
  assignCount(counts, "retryCount", result.metadata.usage.retries);
  assignCount(
    counts,
    "resultOmittedCount",
    result.metadata.resultLimit?.omittedCount,
  );
  assignCount(
    counts,
    "responseOmittedCount",
    result.metadata.responseLimit?.omittedCount,
  );
  return {
    outcome: searchStatus === "failed" ? "failed" : "completed",
    durationMs: finiteNonNegativeInt(durationMs) ?? 0,
    ...projectSearchSelection(args),
    ...(searchStatus ? { searchStatus } : {}),
    ...(typeof result.metadata.executionId === "string" &&
    result.metadata.executionId.length > 0 &&
    result.metadata.executionId.length <= 128
      ? { executionId: result.metadata.executionId }
      : {}),
    providerCount: providers.length,
    ...statusCounts,
    ...counts,
    errorCount: result.errors.length,
    resultLimited: result.metadata.resultLimit?.limited === true,
    responseLimited: result.metadata.responseLimit?.limited === true,
    providers,
  };
}

export function projectSearchFailureEvent(params: {
  readonly args: AgentSearchInput;
  readonly durationMs: number;
  readonly error: unknown;
}): SearchCompletionEvent {
  return {
    outcome: "failed",
    durationMs: finiteNonNegativeInt(params.durationMs) ?? 0,
    ...projectSearchSelection(params.args),
    errorCode: projectSearchErrorCode(params.error),
  };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as PromiseLike<unknown>).then === "function"
  );
}

export function notifySearchCompletion(
  observer: SearchCompletionObserver | undefined,
  event: SearchCompletionEvent,
): void {
  if (!observer) return;
  try {
    const result = observer(event);
    if (isPromiseLike(result)) {
      void Promise.resolve(result).then(undefined, () => {});
    }
  } catch {
    // Observer failures must not change tool results.
  }
}
