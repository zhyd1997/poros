import type { SearchProvider } from "../provider.js";
import type { SearchQuery } from "../request.js";
import type {
  ExecutionStopReason,
  JobOpportunity,
  ProviderExecution,
  SearchError,
  UsageMetrics,
} from "../result.js";
import { diagnostic, totalUsage } from "../page.js";
import { delay } from "../engine/search-clock.js";
import {
  hasCandidateRoom,
  hasGlobalBudget,
  minimumRetryExecutionWindowMs,
  resolveProviderBudget,
  resolveProviderTimeoutMs,
  type SearchRuntimeContext,
} from "../engine/search-context.js";
import {
  computeRetryWait,
  isRateLimitedIssues,
  isRetryableIssues,
  resolveProviderStatus,
} from "./retry-policy.js";
import { executePageAttempt, type PageAttemptOutcome } from "./page-attempt.js";

export interface ProviderCollectionResult {
  seeds?: Map<string, string | undefined>;
  execution: ProviderExecution;
  rows: JobOpportunity[];
  errors: SearchError[];
}

interface PlainLoopState {
  provider: SearchProvider;
  queries: SearchQuery[];
  runtime: SearchRuntimeContext;
  rows: JobOpportunity[];
  errors: SearchError[];
  usage: UsageMetrics[];
  seen: Set<string>;
  budget: number;
  providerTimeoutMs: number;
  minRetryWindowMs: number;
  upstreamTotal?: number;
  queryIndex: number;
  cursor: string | null;
  attempts: number;
  retries: number;
  pageRetries: number;
  retrieved: number;
  successfulPages: number;
  timedOutAttempts: number;
  stop: ExecutionStopReason;
}

function classifyPlainFailure(
  st: PlainLoopState,
  outcome: PageAttemptOutcome,
): {
  action: "retry" | "stop" | "continue";
  waitMs?: number;
  stopReason?: ExecutionStopReason;
} {
  const { issues, nextCursor } = outcome;
  const canRetry =
    isRetryableIssues(issues) &&
    st.pageRetries < st.runtime.policy.retries &&
    st.attempts < st.budget &&
    hasGlobalBudget(st.runtime);

  if (canRetry) {
    const waitMs = computeRetryWait(
      st.pageRetries,
      issues,
      st.runtime.policy,
      st.runtime.time,
    );
    if (
      st.runtime.time.monotonic() + waitMs + st.minRetryWindowMs >
      st.runtime.deadline
    ) {
      return { action: "stop", stopReason: "deadline" };
    }
    return { action: "retry", waitMs };
  }

  const blocksContinuation =
    nextCursor === null ||
    issues.some(
      (issue) =>
        issue.code === "cancelled" ||
        issue.code === "rate-limited" ||
        issue.retryAfterMs !== undefined,
    );
  if (!blocksContinuation) return { action: "continue" };

  const stopReason: ExecutionStopReason = issues.some(
    (issue) => issue.code === "unauthorized",
  )
    ? "unauthorized"
    : issues.every((issue) => issue.code === "timeout")
      ? "timeout"
      : "error";
  return { action: "stop", stopReason };
}

function resolvePostAttemptPagination(
  st: PlainLoopState,
  outcome: PageAttemptOutcome,
): boolean {
  if (isRateLimitedIssues(outcome.issues)) {
    st.stop = "error";
    return false;
  }
  if (outcome.truncatedByProviderCap) {
    st.stop = "candidate-limit";
    return false;
  }
  if (outcome.nextCursor === null) {
    st.queryIndex++;
    if (st.queryIndex === st.queries.length) {
      st.stop = "exhausted";
      return false;
    }
    if (!hasCandidateRoom(st.runtime, st.rows.length)) {
      st.stop = "candidate-limit";
      return false;
    }
    st.cursor = null;
    st.seen.clear();
    return true;
  }
  if (!hasCandidateRoom(st.runtime, st.rows.length)) {
    st.stop = "candidate-limit";
    return false;
  }
  if (!st.provider.capabilities.pagination || st.seen.has(outcome.nextCursor)) {
    st.errors.push(diagnostic(st.provider.id, "invalid-response"));
    st.stop = st.seen.has(outcome.nextCursor) ? "repeated-cursor" : "error";
    return false;
  }
  st.seen.add(outcome.nextCursor);
  st.cursor = outcome.nextCursor;
  return true;
}

async function stepPlainCollection(st: PlainLoopState): Promise<boolean> {
  if (!hasCandidateRoom(st.runtime, st.rows.length)) {
    st.stop = "candidate-limit";
    return false;
  }
  const previous = st.rows.length;
  const outcome = await executePageAttempt({
    provider: st.provider,
    query: st.queries[st.queryIndex]!,
    cursor: st.cursor,
    providerTimeoutMs: st.providerTimeoutMs,
    runtime: st.runtime,
    rows: st.rows,
    usage: st.usage,
    onDispatchStart: () => {
      st.attempts++;
      if (st.pageRetries) st.retries++;
    },
  });
  if (st.queryIndex === 0) st.upstreamTotal ??= outcome.upstreamTotal;
  st.retrieved += outcome.retrieved;
  st.timedOutAttempts += outcome.timedOutAttempts;

  if (outcome.candidateLimitBlocked || outcome.budgetBlocked) {
    st.stop = outcome.candidateLimitBlocked ? "candidate-limit" : "budget";
    return false;
  }

  if (outcome.issues.length && previous === st.rows.length) {
    const decision = classifyPlainFailure(st, outcome);
    if (decision.action === "retry") {
      await delay(decision.waitMs!, st.runtime.signal, st.runtime.time);
      st.pageRetries++;
      return true;
    }
    if (decision.action === "stop") {
      st.errors.push(...outcome.issues);
      st.stop = decision.stopReason!;
      return false;
    }
  } else {
    st.successfulPages++;
  }

  st.errors.push(...outcome.issues);
  st.pageRetries = 0;
  return resolvePostAttemptPagination(st, outcome);
}

async function runPlainLoop(st: PlainLoopState) {
  const { runtime, provider } = st;
  try {
    while (st.attempts < st.budget && hasGlobalBudget(runtime)) {
      const keepGoing = await stepPlainCollection(st);
      if (!keepGoing) break;
    }
  } catch (error) {
    if (!runtime.signal.aborted) throw error;
    st.stop = runtime.deadlineController.signal.aborted
      ? "deadline"
      : "cancelled";
    st.errors.push(
      diagnostic(provider.id, st.stop === "deadline" ? "timeout" : "cancelled"),
    );
  }
}
export async function collectProvider(
  provider: SearchProvider,
  queries: SearchQuery[],
  runtime: SearchRuntimeContext,
): Promise<ProviderCollectionResult> {
  const start = runtime.time.monotonic();
  const providerTimeoutMs = resolveProviderTimeoutMs(
    runtime.policy,
    provider.id,
  );
  const hasCustomTimeout = Object.hasOwn(
    runtime.policy.providerTimeouts,
    provider.id,
  );
  const st: PlainLoopState = {
    provider,
    queries,
    runtime,
    rows: [],
    errors: [],
    usage: [],
    seen: new Set(),
    budget: resolveProviderBudget(runtime.policy, provider.id),
    providerTimeoutMs,
    minRetryWindowMs: minimumRetryExecutionWindowMs(providerTimeoutMs),
    queryIndex: 0,
    cursor: null,
    attempts: 0,
    retries: 0,
    pageRetries: 0,
    retrieved: 0,
    successfulPages: 0,
    timedOutAttempts: 0,
    stop: "budget",
  };

  await runPlainLoop(st);
  const metrics = totalUsage(st.usage);
  metrics.retries += st.retries;
  const status = resolveProviderStatus(
    st.stop,
    st.errors.length,
    st.attempts,
    st.successfulPages,
  );
  return {
    execution: {
      provider: provider.id,
      status,
      attempts: st.attempts,
      latencyMs: Math.max(0, runtime.time.monotonic() - start),
      ...(st.upstreamTotal !== undefined
        ? { upstreamTotal: st.upstreamTotal }
        : {}),
      retrieved: st.retrieved,
      valid: st.rows.length,
      stopReason: st.stop,
      usage: metrics,
      ...(hasCustomTimeout || st.timedOutAttempts > 0
        ? { timeoutMs: providerTimeoutMs }
        : {}),
      ...(st.timedOutAttempts > 0
        ? { timedOutAttempts: st.timedOutAttempts }
        : {}),
    },
    rows: st.rows,
    errors: st.errors,
  };
}
