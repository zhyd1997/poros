import type {
  ProviderExecutionPlan,
  ProviderExecutionUnit,
} from "../provider.js";
import type {
  ExecutionStopReason,
  ProviderExecution,
  ScopeExecution,
  UsageMetrics,
} from "../result.js";
import { dominantStopReason, resolveProviderStatus } from "./retry-policy.js";
import type { UnitState } from "./planned-scopes.js";

function buildScopeSummary(
  scope: string,
  members: readonly UnitState[],
): ScopeExecution {
  const scopeExecuted = members.filter((u) => u.attempts > 0).length;
  const scopeAttempts = members.reduce((sum, u) => sum + u.attempts, 0);
  const scopeRetrieved = members.reduce((sum, u) => sum + u.retrieved, 0);
  const scopeValid = members.reduce((sum, u) => sum + u.valid, 0);
  const scopeSuccessful = members.reduce(
    (sum, u) => sum + u.successfulPages,
    0,
  );
  const scopeErrorCodes = [...new Set(members.flatMap((u) => u.errorCodes))];
  const scopeStop = dominantStopReason(members.map((u) => u.stopReason));
  const scopeStatus: ScopeExecution["status"] =
    scopeExecuted === 0
      ? "skipped"
      : members.every((u) => u.status === "complete")
        ? "complete"
        : scopeSuccessful > 0
          ? "partial"
          : "failed";
  return {
    scope,
    status: scopeStatus,
    plannedUnits: members.length,
    executedUnits: scopeExecuted,
    attempts: scopeAttempts,
    retrieved: scopeRetrieved,
    valid: scopeValid,
    stopReason: scopeStop,
    ...(scopeErrorCodes.length > 0 ? { errorCodes: scopeErrorCodes } : {}),
  };
}

export function summarizeScopes(
  executionPlan: ProviderExecutionPlan,
  orderedUnits: readonly ProviderExecutionUnit[],
  unitStates: readonly UnitState[],
  distinctUnitGroups: ReadonlySet<string>,
): ScopeExecution[] | undefined {
  if (distinctUnitGroups.size === 0) return undefined;

  const scopeOrder: string[] = [];
  for (const group of executionPlan.groups ?? []) {
    if (distinctUnitGroups.has(group) && !scopeOrder.includes(group)) {
      scopeOrder.push(group);
    }
  }
  for (const unit of orderedUnits) {
    if (unit.group && !scopeOrder.includes(unit.group)) {
      scopeOrder.push(unit.group);
    }
  }

  return scopeOrder.map((scope) =>
    buildScopeSummary(
      scope,
      unitStates.filter((u) => u.unit.group === scope),
    ),
  );
}

export function buildPlannedExecution(params: {
  providerId: string;
  executionPlan: ProviderExecutionPlan;
  orderedUnits: readonly ProviderExecutionUnit[];
  unitStates: readonly UnitState[];
  distinctUnitGroups: ReadonlySet<string>;
  attempts: number;
  retrieved: number;
  valid: number;
  successfulPages: number;
  errorCount: number;
  latencyMs: number;
  metrics: UsageMetrics;
  providerTimeoutMs: number;
  hasCustomTimeout: boolean;
  timedOutAttempts: number;
  providerTerminalStop?: ExecutionStopReason;
}): ProviderExecution {
  const {
    providerId,
    executionPlan,
    orderedUnits,
    unitStates,
    distinctUnitGroups,
    attempts,
    retrieved,
    valid,
    successfulPages,
    errorCount,
    latencyMs,
    metrics,
    providerTimeoutMs,
    hasCustomTimeout,
    timedOutAttempts,
    providerTerminalStop,
  } = params;
  const executedUnits = unitStates.filter((u) => u.attempts > 0).length;
  const scopes = summarizeScopes(
    executionPlan,
    orderedUnits,
    unitStates,
    distinctUnitGroups,
  );
  const stop =
    providerTerminalStop ??
    dominantStopReason(unitStates.map((u) => u.stopReason));
  const status = resolveProviderStatus(
    stop,
    errorCount,
    attempts,
    successfulPages,
  );

  return {
    provider: providerId,
    status,
    attempts,
    latencyMs,
    retrieved,
    valid,
    stopReason: stop,
    usage: metrics,
    ...(hasCustomTimeout || timedOutAttempts > 0
      ? { timeoutMs: providerTimeoutMs }
      : {}),
    ...(timedOutAttempts > 0 ? { timedOutAttempts } : {}),
    ...(executionPlan.strategy !== undefined
      ? { strategy: executionPlan.strategy }
      : {}),
    plannedUnits: unitStates.length,
    executedUnits,
    skippedUnits: unitStates.length - executedUnits,
    ...(executionPlan.groups !== undefined
      ? { configuredScopes: [...executionPlan.groups] }
      : {}),
    ...(scopes !== undefined ? { scopes } : {}),
  };
}
