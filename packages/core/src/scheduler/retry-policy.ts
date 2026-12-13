import type { ExecutionPolicy } from "../request.js";
import type {
  ExecutionStopReason,
  ProviderExecution,
  SearchError,
} from "../result.js";
import type { SearchClock } from "../engine/search-clock.js";

const RETRYABLE_ERROR_CODES = new Set<SearchError["code"]>([
  "rate-limited",
  "unavailable",
  "timeout",
]);

export const STOP_REASON_PRIORITY: readonly ExecutionStopReason[] = [
  "cancelled",
  "deadline",
  "unauthorized",
  "timeout",
  "error",
  "repeated-cursor",
  "candidate-limit",
  "budget",
  "exhausted",
];

export function dominantStopReason(
  reasons: readonly ExecutionStopReason[],
): ExecutionStopReason {
  for (const candidate of STOP_REASON_PRIORITY) {
    if (reasons.includes(candidate)) return candidate;
  }
  return "exhausted";
}

export function isRetryableIssues(issues: readonly SearchError[]): boolean {
  return (
    issues.length > 0 &&
    issues.every(
      (issue) => issue.retryable && RETRYABLE_ERROR_CODES.has(issue.code),
    )
  );
}

export function isRateLimitedIssues(issues: readonly SearchError[]): boolean {
  return issues.some(
    (issue) =>
      issue.code === "rate-limited" || issue.retryAfterMs !== undefined,
  );
}

export function computeRetryWait(
  pageRetries: number,
  issues: readonly SearchError[],
  policy: ExecutionPolicy,
  time: SearchClock,
): number {
  const base = 100 * 2 ** Math.min(pageRetries, 8);
  const jitter =
    policy.retryJitterRatio > 0
      ? Math.floor(
          base * policy.retryJitterRatio * (time.random?.() ?? Math.random()),
        )
      : 0;
  return issues.reduce(
    (ms, issue) => Math.max(ms, issue.retryAfterMs ?? 0),
    base + jitter,
  );
}

export function resolveProviderStatus(
  stop: ExecutionStopReason,
  errorCount: number,
  attempts: number,
  successfulPages: number,
): ProviderExecution["status"] {
  if (stop === "exhausted" && errorCount === 0) return "complete";
  if (attempts === 0) return "skipped";
  return successfulPages > 0 ? "partial" : "failed";
}
