import {
  AgentRuntimeError,
  type AgentSearchInput,
  type ProjectedSearchResult,
} from "@workspace/agent-runtime";
import {
  finiteNonNegativeInt,
  projectProviderDiagnostics,
  type SearchProviderDiagnostic,
} from "./provider-diagnostics.js";

const PROFILE_NAMES = new Set(["quick", "standard", "deep"]);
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

export type { SearchProviderDiagnostic };
export { isAbnormalProvider } from "./provider-diagnostics.js";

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

function assignCount(
  target: Record<string, number>,
  key: string,
  value: unknown,
): void {
  const parsed = finiteNonNegativeInt(value);
  if (parsed !== undefined) target[key] = parsed;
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

export function projectSearchSuccessEvent(params: {
  readonly args: AgentSearchInput;
  readonly result: ProjectedSearchResult;
  readonly durationMs: number;
}): SearchCompletionEvent {
  const { args, result, durationMs } = params;
  const projected = projectProviderDiagnostics(result);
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
    providerCount: projected.providers.length,
    completedProviders: projected.completedProviders,
    partialProviders: projected.partialProviders,
    failedProviders: projected.failedProviders,
    skippedProviders: projected.skippedProviders,
    ...counts,
    errorCount: result.errors.length,
    resultLimited: result.metadata.resultLimit?.limited === true,
    responseLimited: result.metadata.responseLimit?.limited === true,
    providers: projected.providers,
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
