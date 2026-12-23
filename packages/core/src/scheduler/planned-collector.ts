import type { ProviderExecutionPlan, SearchProvider } from "../provider.js";
import type { ExecutionStopReason, SearchError } from "../result.js";
import { diagnostic, totalUsage } from "../page.js";
import { delay } from "../engine/search-clock.js";
import {
  hasCandidateRoom,
  hasGlobalBudget,
  resolveProviderTimeoutMs,
  type SearchRuntimeContext,
} from "../engine/search-context.js";
import {
  computeRetryWait,
  isRateLimitedIssues,
  isRetryableIssues,
} from "./retry-policy.js";
import { executePageAttempt, type PageAttemptOutcome } from "./page-attempt.js";
import type { ProviderCollectionResult } from "./provider-collector.js";
import { buildPlannedExecution } from "./execution-summary.js";
import {
  capTotalPlannedUnits,
  computeScopeCap,
  createInitialUnits,
  createPlannedLoopState,
  enqueueFairly,
  finalizeUnfinishedUnits,
  markUnitStopped,
  recordUnitIssues,
  type PlannedLoopState,
  type UnitState,
} from "./planned-scopes.js";

export { capTotalPlannedUnits };

function handlePlannedFailure(
  st: PlannedLoopState,
  state: UnitState,
  outcome: PageAttemptOutcome,
): "continue" | "break" | "proceed" {
  const { issues, nextCursor } = outcome;
  if (issues.some((issue) => issue.code === "unauthorized")) {
    markUnitStopped(st.errors, state, issues, "unauthorized");
    st.providerTerminalStop = "unauthorized";
    return "break";
  }
  if (issues.some((issue) => issue.code === "cancelled")) {
    markUnitStopped(st.errors, state, issues, "cancelled");
    st.providerTerminalStop = "cancelled";
    return "break";
  }

  const isRateLimited = isRateLimitedIssues(issues);
  const canRetry =
    isRetryableIssues(issues) &&
    state.pageRetries < st.runtime.policy.retries &&
    st.attempts < st.budget &&
    hasGlobalBudget(st.runtime);

  if (canRetry) {
    return schedulePlannedRetry(st, state, issues, isRateLimited);
  }
  if (isRateLimited) {
    markUnitStopped(st.errors, state, issues, "error");
    st.providerTerminalStop = "error";
    return "break";
  }
  if (nextCursor === null) {
    const reason = issues.every((issue) => issue.code === "timeout")
      ? "timeout"
      : "error";
    markUnitStopped(st.errors, state, issues, reason);
    return "continue";
  }
  return "proceed";
}

function schedulePlannedRetry(
  st: PlannedLoopState,
  state: UnitState,
  issues: readonly SearchError[],
  isRateLimited: boolean,
): "continue" | "break" {
  const wait = computeRetryWait(
    state.pageRetries,
    issues,
    st.runtime.policy,
    st.runtime.time,
  );
  const readyAt = st.runtime.time.monotonic() + wait;
  if (readyAt + st.minRetryWindowMs > st.runtime.deadline) {
    markUnitStopped(st.errors, state, issues, "deadline");
    if (isRateLimited) {
      st.providerTerminalStop = "deadline";
      return "break";
    }
    return "continue";
  }
  state.readyAt = readyAt;
  state.pageRetries++;
  state.pendingIssues = [...issues];
  if (isRateLimited) {
    st.providerBackoffUntil = Math.max(st.providerBackoffUntil, readyAt);
    st.queue.unshift(state);
  } else {
    enqueueFairly(st.queue, state);
  }
  return "continue";
}

function advancePlannedUnit(
  st: PlannedLoopState,
  state: UnitState,
  outcome: PageAttemptOutcome,
): boolean {
  recordUnitIssues(st.errors, state, outcome.issues);
  state.pageRetries = 0;

  if (isRateLimitedIssues(outcome.issues)) {
    state.done = true;
    state.stopReason = "error";
    state.status = "partial";
    st.providerTerminalStop = "error";
    return false;
  }
  if (outcome.truncatedByProviderCap) {
    state.done = true;
    state.stopReason = "candidate-limit";
    state.status = "partial";
    st.providerTerminalStop = "candidate-limit";
    return false;
  }
  if (outcome.truncatedByScopeCap) {
    state.done = true;
    state.stopReason = "candidate-limit";
    state.status = "partial";
    return true;
  }
  if (outcome.nextCursor === null) {
    state.done = true;
    state.stopReason = "exhausted";
    state.status = state.errorCodes.length ? "partial" : "complete";
    return true;
  }
  if (!hasCandidateRoom(st.runtime, st.rows.length)) {
    state.done = true;
    state.stopReason = "candidate-limit";
    state.status = "partial";
    st.providerTerminalStop = "candidate-limit";
    return false;
  }
  return enqueuePlannedContinuation(st, state, outcome.nextCursor);
}

function enqueuePlannedContinuation(
  st: PlannedLoopState,
  state: UnitState,
  nextCursor: string,
): boolean {
  if (
    !st.provider.capabilities.pagination ||
    state.seenCursors.has(nextCursor)
  ) {
    const invalidIssue = diagnostic(
      st.provider.id,
      "invalid-response",
      false,
      undefined,
      state.unit.group,
    );
    recordUnitIssues(st.errors, state, [invalidIssue]);
    state.done = true;
    state.stopReason = state.seenCursors.has(nextCursor)
      ? "repeated-cursor"
      : "error";
    state.status = "partial";
    return true;
  }
  state.seenCursors.add(nextCursor);
  state.cursor = nextCursor;
  enqueueFairly(st.queue, state);
  return true;
}

async function waitUntilUnitReady(
  st: PlannedLoopState,
  state: UnitState,
): Promise<"ready" | "skip-unit" | "deadline-stop"> {
  const waitUntil = Math.max(state.readyAt, st.providerBackoffUntil);
  const now = st.runtime.time.monotonic();
  if (waitUntil <= now) return "ready";

  if (waitUntil >= st.runtime.deadline) {
    markUnitStopped(st.errors, state, state.pendingIssues, "deadline");
    return st.providerBackoffUntil >= st.runtime.deadline
      ? "deadline-stop"
      : "skip-unit";
  }
  await delay(waitUntil - now, st.runtime.signal, st.runtime.time);
  return "ready";
}

async function stepPlannedCollection(st: PlannedLoopState): Promise<boolean> {
  if (!hasCandidateRoom(st.runtime, st.rows.length)) {
    st.providerTerminalStop = "candidate-limit";
    return false;
  }
  const state = st.queue.shift()!;
  st.activeScope = state.unit.group;

  const waitStatus = await waitUntilUnitReady(st, state);
  if (waitStatus === "deadline-stop") {
    st.providerTerminalStop = "deadline";
    return false;
  }
  if (waitStatus === "skip-unit") return true;

  const previous = st.rows.length;
  const outcome = await executePageAttempt({
    provider: st.provider,
    query: state.unit.query,
    cursor: state.cursor,
    providerTimeoutMs: st.providerTimeoutMs,
    runtime: st.runtime,
    rows: st.rows,
    usage: st.usage,
    scope: state.unit.group,
    unit: state.unit,
    computeScopeCap: (available) =>
      computeScopeCap({
        hasMultipleScopes: st.hasMultipleScopes,
        available,
        state,
        queue: st.queue,
        budget: st.budget,
        attempts: st.attempts,
        runtime: st.runtime,
      }),
    onDispatchStart: () => {
      st.attempts++;
      state.attempts++;
      if (state.pageRetries) st.retries++;
    },
  });
  outcome.seeds?.forEach((url) => st.seeds.set(url, state.unit.group));
  st.retrieved += outcome.retrieved;
  state.retrieved += outcome.retrieved;
  state.valid += outcome.accepted;
  st.timedOutAttempts += outcome.timedOutAttempts;

  if (outcome.candidateLimitBlocked || outcome.budgetBlocked) {
    st.queue.unshift(state);
    st.providerTerminalStop = outcome.candidateLimitBlocked
      ? "candidate-limit"
      : "budget";
    return false;
  }

  if (outcome.issues.length && previous === st.rows.length) {
    const decision = handlePlannedFailure(st, state, outcome);
    if (decision === "break") return false;
    if (decision === "continue") return true;
  } else {
    st.successfulPages++;
    state.successfulPages++;
    state.pendingIssues = [];
  }

  return advancePlannedUnit(st, state, outcome);
}

async function runPlannedLoop(st: PlannedLoopState): Promise<void> {
  try {
    while (
      st.queue.length > 0 &&
      st.attempts < st.budget &&
      hasGlobalBudget(st.runtime)
    ) {
      if (!(await stepPlannedCollection(st))) break;
    }
  } catch (error) {
    if (!st.runtime.signal.aborted) throw error;
    const abortStop: ExecutionStopReason = st.runtime.deadlineController.signal
      .aborted
      ? "deadline"
      : "cancelled";
    st.providerTerminalStop = abortStop;
    st.errors.push(
      diagnostic(
        st.provider.id,
        abortStop === "deadline" ? "timeout" : "cancelled",
        false,
        undefined,
        st.activeScope,
      ),
    );
  }
}

export async function collectPlannedProvider(
  provider: SearchProvider,
  executionPlan: ProviderExecutionPlan,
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
  const { orderedUnits, unitStates, distinctUnitGroups } =
    createInitialUnits(executionPlan);
  const st = createPlannedLoopState({
    provider,
    executionPlan,
    runtime,
    providerTimeoutMs,
    unitStates,
    hasMultipleScopes: distinctUnitGroups.size > 1,
  });

  await runPlannedLoop(st);

  finalizeUnfinishedUnits({
    unitStates,
    errors: st.errors,
    providerTerminalStop: st.providerTerminalStop,
    hasRoom: hasCandidateRoom(runtime, st.rows.length),
  });

  const metrics = totalUsage(st.usage);
  metrics.retries += st.retries;
  return {
    seeds: st.seeds,
    execution: buildPlannedExecution({
      providerId: provider.id,
      executionPlan,
      orderedUnits,
      unitStates,
      distinctUnitGroups,
      attempts: st.attempts,
      retrieved: st.retrieved,
      valid: st.rows.length,
      successfulPages: st.successfulPages,
      errorCount: st.errors.length,
      latencyMs: Math.max(0, runtime.time.monotonic() - start),
      metrics,
      providerTimeoutMs,
      hasCustomTimeout,
      timedOutAttempts: st.timedOutAttempts,
      providerTerminalStop: st.providerTerminalStop,
    }),
    rows: st.rows,
    errors: st.errors,
  };
}
