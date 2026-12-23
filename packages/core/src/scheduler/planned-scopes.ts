import type {
  ProviderExecutionPlan,
  ProviderExecutionUnit,
  SearchProvider,
} from "../provider.js";
import type {
  ExecutionStopReason,
  JobOpportunity,
  SearchError,
  UsageMetrics,
} from "../result.js";
import {
  minimumRetryExecutionWindowMs,
  resolveProviderBudget,
  type SearchRuntimeContext,
} from "../engine/search-context.js";

export interface UnitState {
  unit: ProviderExecutionUnit;
  cursor: string | null;
  seenCursors: Set<string>;
  attempts: number;
  pageRetries: number;
  retrieved: number;
  valid: number;
  successfulPages: number;
  done: boolean;
  status: "pending" | "complete" | "partial" | "skipped" | "failed";
  stopReason: ExecutionStopReason;
  errorCodes: SearchError["code"][];
  pendingIssues: SearchError[];
  readyAt: number;
}

export interface PlannedLoopState {
  seeds: Map<string, string | undefined>;
  provider: SearchProvider;
  executionPlan: ProviderExecutionPlan;
  runtime: SearchRuntimeContext;
  rows: JobOpportunity[];
  errors: SearchError[];
  usage: UsageMetrics[];
  budget: number;
  providerTimeoutMs: number;
  minRetryWindowMs: number;
  hasMultipleScopes: boolean;
  queue: UnitState[];
  attempts: number;
  retries: number;
  retrieved: number;
  successfulPages: number;
  timedOutAttempts: number;
  providerBackoffUntil: number;
  providerTerminalStop?: ExecutionStopReason;
  activeScope?: string;
}

export function createPlannedLoopState(params: {
  provider: SearchProvider;
  executionPlan: ProviderExecutionPlan;
  runtime: SearchRuntimeContext;
  providerTimeoutMs: number;
  unitStates: UnitState[];
  hasMultipleScopes: boolean;
}): PlannedLoopState {
  const {
    provider,
    executionPlan,
    runtime,
    providerTimeoutMs,
    unitStates,
    hasMultipleScopes,
  } = params;
  return {
    provider,
    executionPlan,
    runtime,
    seeds: new Map(),
    rows: [],
    errors: [],
    usage: [],
    budget: resolveProviderBudget(runtime.policy, provider.id),
    providerTimeoutMs,
    minRetryWindowMs: minimumRetryExecutionWindowMs(providerTimeoutMs),
    hasMultipleScopes,
    queue: [...unitStates],
    attempts: 0,
    retries: 0,
    retrieved: 0,
    successfulPages: 0,
    timedOutAttempts: 0,
    providerBackoffUntil: 0,
  };
}

export function enqueueFairly(queue: UnitState[], state: UnitState): void {
  const unitPriority = state.unit.priority ?? 0;
  let insertAt = queue.length;
  for (let i = 0; i < queue.length; i++) {
    const candidatePriority = queue[i]!.unit.priority ?? 0;
    if (candidatePriority > unitPriority) {
      insertAt = i;
      break;
    }
  }
  queue.splice(insertAt, 0, state);
}

function findLowestPriorityRemovableUnit(
  entries: { executionPlan?: ProviderExecutionPlan }[],
): { entryIndex: number; unitIndex: number } | null {
  let maxPriority = -1;
  let targetEntryIndex = -1;
  let targetUnitIndex = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const units = entries[i]!.executionPlan?.units;
    if (!units || units.length <= 1) continue;
    for (let j = units.length - 1; j >= 0; j--) {
      const priority = units[j]!.priority ?? 0;
      if (priority > maxPriority) {
        maxPriority = priority;
        targetEntryIndex = i;
        targetUnitIndex = j;
      }
    }
  }
  if (targetEntryIndex === -1 || targetUnitIndex === -1) return null;
  return { entryIndex: targetEntryIndex, unitIndex: targetUnitIndex };
}

export function capTotalPlannedUnits(
  entries: { id: string; executionPlan?: ProviderExecutionPlan }[],
  maxTotal: number,
): void {
  let total = entries.reduce(
    (sum, entry) => sum + (entry.executionPlan?.units.length ?? 1),
    0,
  );
  while (total > maxTotal) {
    const target = findLowestPriorityRemovableUnit(entries);
    if (!target) break;
    entries[target.entryIndex]!.executionPlan!.units.splice(
      target.unitIndex,
      1,
    );
    total--;
  }
}

export function createInitialUnits(executionPlan: ProviderExecutionPlan): {
  orderedUnits: ProviderExecutionUnit[];
  unitStates: UnitState[];
  distinctUnitGroups: Set<string>;
} {
  const orderedUnits = executionPlan.units
    .map((unit, index) => ({ unit, index }))
    .sort(
      (a, b) =>
        (a.unit.priority ?? 0) - (b.unit.priority ?? 0) || a.index - b.index,
    )
    .map((entry) => entry.unit);

  const unitStates: UnitState[] = orderedUnits.map((unit) => ({
    unit,
    cursor: null,
    seenCursors: new Set<string>(),
    attempts: 0,
    pageRetries: 0,
    retrieved: 0,
    valid: 0,
    successfulPages: 0,
    done: false,
    status: "pending",
    stopReason: "budget",
    errorCodes: [],
    pendingIssues: [],
    readyAt: 0,
  }));

  const distinctUnitGroups = new Set(
    orderedUnits
      .map((unit) => unit.group)
      .filter((group): group is string => group !== undefined),
  );
  return { orderedUnits, unitStates, distinctUnitGroups };
}

export function computeScopeCap(params: {
  hasMultipleScopes: boolean;
  available: number;
  state: UnitState;
  queue: readonly UnitState[];
  budget: number;
  attempts: number;
  runtime: SearchRuntimeContext;
}): number {
  const {
    hasMultipleScopes,
    available,
    state,
    queue,
    budget,
    attempts,
    runtime,
  } = params;
  if (!hasMultipleScopes) return available;

  const currentPriority = state.unit.priority ?? 0;
  const remainingScopesInTier = new Set<string>();
  if (state.unit.group) remainingScopesInTier.add(state.unit.group);
  for (const queued of queue) {
    if ((queued.unit.priority ?? 0) === currentPriority && queued.unit.group) {
      remainingScopesInTier.add(queued.unit.group);
    }
  }
  const remainingProviderBudget = Math.max(1, budget - attempts);
  const remainingGlobalBudget =
    runtime.policy.totalRequestBudget === undefined
      ? remainingProviderBudget
      : Math.max(
          1,
          runtime.policy.totalRequestBudget - runtime.totalDispatched,
        );
  const remainingDispatchCapacity = Math.min(
    remainingProviderBudget,
    remainingGlobalBudget,
  );
  const effectiveRemainingScopes = Math.max(
    1,
    Math.min(remainingScopesInTier.size, remainingDispatchCapacity),
  );
  return Math.max(1, Math.ceil(available / effectiveRemainingScopes));
}

export function recordUnitIssues(
  errors: SearchError[],
  state: UnitState,
  list: readonly SearchError[],
): void {
  for (const issue of list) {
    errors.push(issue);
    if (!state.errorCodes.includes(issue.code)) {
      state.errorCodes.push(issue.code);
    }
  }
}

export function markUnitStopped(
  errors: SearchError[],
  state: UnitState,
  issues: readonly SearchError[],
  stopReason: ExecutionStopReason,
): void {
  recordUnitIssues(errors, state, issues);
  state.pendingIssues = [];
  state.done = true;
  state.stopReason = stopReason;
  state.status = state.successfulPages > 0 ? "partial" : "failed";
}

function resolveFailedUnitStopReason(
  state: UnitState,
  providerTerminalStop: ExecutionStopReason | undefined,
  fallbackReason: ExecutionStopReason,
): ExecutionStopReason {
  if (providerTerminalStop) return providerTerminalStop;
  if (state.errorCodes.includes("unauthorized")) return "unauthorized";
  return state.errorCodes.length > 0 ? "error" : fallbackReason;
}

export function finalizeUnfinishedUnits(params: {
  unitStates: UnitState[];
  errors: SearchError[];
  providerTerminalStop?: ExecutionStopReason;
  hasRoom: boolean;
}): void {
  const { unitStates, errors, providerTerminalStop, hasRoom } = params;
  const fallbackReason: ExecutionStopReason =
    providerTerminalStop ?? (!hasRoom ? "candidate-limit" : "budget");

  for (const state of unitStates) {
    if (state.done) continue;
    if (state.pendingIssues.length > 0) {
      recordUnitIssues(errors, state, state.pendingIssues);
      state.pendingIssues = [];
    }
    if (state.attempts === 0) {
      state.status = "skipped";
      state.stopReason = fallbackReason;
    } else if (state.successfulPages > 0) {
      state.status = "partial";
      state.stopReason = fallbackReason;
    } else {
      state.status = "failed";
      state.stopReason = resolveFailedUnitStopReason(
        state,
        providerTerminalStop,
        fallbackReason,
      );
    }
    state.done = true;
  }
}
