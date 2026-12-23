import {
  EXECUTION_LIMITS,
  enforceExecutionPolicyBounds,
  planFilterPushdown,
  validateProviderExecutionPlan,
  type ExecutionPolicy,
} from "@workspace/core";
import {
  redactSecretText,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { findBuiltInProvider } from "@workspace/providers";
import {
  createPlannerAdapter,
  findBlockedProvider,
  type ProviderConfigEntry,
} from "./assembly.js";
import {
  collectBudgetConflictWarnings,
  providerTimeoutCeilingFor,
  validateHostedProviderOptionCeilings,
} from "./limits-validation.js";
import type { AgentHostBounds } from "./limits.js";
import { computeEffectiveProviderMaxTimeouts } from "./operation-context.js";
import type {
  AgentSearchInput,
  ProviderPlanValidation,
  ValidationIssue,
} from "./schemas.js";

export function resolveEffectiveBounds(
  hostBounds: AgentHostBounds,
  gatewayCaps?: CapabilitiesResponse,
): AgentHostBounds {
  if (!gatewayCaps) return hostBounds;
  return {
    ...hostBounds,
    maxProviderPageSize: Math.min(
      hostBounds.maxProviderPageSize,
      gatewayCaps.limits.maxPageSize,
    ),
    maxTimeoutMs: Math.min(
      hostBounds.maxTimeoutMs,
      gatewayCaps.limits.maxTimeoutMs,
    ),
    providerMaxTimeouts: computeEffectiveProviderMaxTimeouts(
      hostBounds,
      gatewayCaps,
    ),
  };
}

function resolveDefaultProviderTimeouts(
  selectedProviders: readonly string[],
  rawExecution: AgentSearchInput["execution"] | undefined,
  boundedPolicy: ExecutionPolicy,
  bounds: AgentHostBounds,
): Record<string, number> | undefined {
  const resolved: Record<string, number> = {
    ...boundedPolicy.providerTimeouts,
  };
  const allowDescriptorExtensions = rawExecution?.timeoutMs === undefined;
  for (const providerId of selectedProviders) {
    if (resolved[providerId] !== undefined) continue;
    const ceiling = providerTimeoutCeilingFor(bounds, providerId);
    if (allowDescriptorExtensions) {
      const descriptor = findBuiltInProvider(providerId);
      if (
        descriptor?.defaultTimeoutMs &&
        descriptor.defaultTimeoutMs > boundedPolicy.timeoutMs &&
        ceiling > boundedPolicy.timeoutMs
      ) {
        resolved[providerId] = Math.min(
          descriptor.defaultTimeoutMs,
          ceiling,
          bounds.maxProviderTimeoutMs,
          boundedPolicy.deadlineMs,
        );
        continue;
      }
    }
    if (ceiling < boundedPolicy.timeoutMs) {
      resolved[providerId] = Math.min(ceiling, boundedPolicy.deadlineMs);
    }
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

export interface FinalizedExecutionPolicy {
  readonly policy: ExecutionPolicy;
  readonly effectiveTimeoutMs: number;
  readonly effectiveProviderPageSize: number | undefined;
  readonly effectiveProviderTimeouts: Record<string, number> | undefined;
  readonly conflictIssues: ValidationIssue[];
}

export function finalizeEffectiveExecutionPolicy(params: {
  readonly selectedProviders: readonly string[];
  readonly rawExecution: AgentSearchInput["execution"] | undefined;
  readonly hostBoundedPolicy: ExecutionPolicy;
  readonly effectiveBounds: AgentHostBounds;
}): FinalizedExecutionPolicy {
  const bounded = enforceExecutionPolicyBounds(
    params.hostBoundedPolicy,
    params.effectiveBounds,
  );
  const coreImplicitPageSize = Math.min(100, Math.max(bounded.maxResults, 25));
  const effectiveProviderPageSize =
    bounded.providerPageSize !== undefined
      ? bounded.providerPageSize
      : params.effectiveBounds.maxProviderPageSize < coreImplicitPageSize
        ? params.effectiveBounds.maxProviderPageSize
        : undefined;
  const effectiveProviderTimeouts = resolveDefaultProviderTimeouts(
    params.selectedProviders,
    params.rawExecution,
    bounded,
    params.effectiveBounds,
  );
  const policy: ExecutionPolicy = {
    ...bounded,
    ...(effectiveProviderPageSize !== undefined
      ? { providerPageSize: effectiveProviderPageSize }
      : {}),
    ...(effectiveProviderTimeouts
      ? { providerTimeouts: effectiveProviderTimeouts }
      : {}),
  };
  const conflictIssues: ValidationIssue[] = [];
  collectBudgetConflictWarnings(policy, conflictIssues);
  return {
    policy,
    effectiveTimeoutMs: policy.timeoutMs,
    effectiveProviderPageSize,
    effectiveProviderTimeouts,
    conflictIssues,
  };
}

export interface PlannedProvidersSummary {
  readonly providerPlans: ProviderPlanValidation[];
  readonly totalPlannedUnits: number;
  readonly totalBudgetSufficient: boolean;
  readonly issues: ValidationIssue[];
}

function appendBudgetIssues(params: {
  readonly providerId: string;
  readonly plannedUnits: number;
  readonly effectiveBudget: number;
  readonly configuredScopes?: readonly string[];
  readonly hasLlm: boolean;
  readonly issues: ValidationIssue[];
}): void {
  if (params.effectiveBudget < params.plannedUnits) {
    const scopeText = params.configuredScopes
      ? ` across scopes [${params.configuredScopes.join(", ")}]`
      : "";
    params.issues.push({
      severity: "warning",
      scope: "local",
      code: "scope-budget-shortfall",
      path: `execution.providerBudgets.${params.providerId}`,
      provider: params.providerId,
      message: `Provider '${params.providerId}' planned ${params.plannedUnits} execution units${scopeText}, but effective request budget is ${params.effectiveBudget}. Remaining units will be skipped with stopReason='budget'.`,
    });
  } else if (
    params.hasLlm &&
    params.plannedUnits * 3 > params.effectiveBudget
  ) {
    params.issues.push({
      severity: "warning",
      scope: "local",
      code: "expansion-budget-shortfall",
      path: `execution.providerBudgets.${params.providerId}`,
      provider: params.providerId,
      message: `Query expansion can add up to 2 variants (up to ${params.plannedUnits * 3} units for '${params.providerId}'), exceeding effective request budget (${params.effectiveBudget}). Expanded variants beyond budget will be skipped with stopReason='budget'.`,
    });
  }
}

function warnOptionalRequests(
  adapter: ReturnType<typeof createPlannerAdapter>,
  issues: ValidationIssue[],
) {
  const providerId = adapter.id;
  const extra =
    (adapter.discovery?.maxRequests ?? 0) +
    (adapter.enrichment?.maxRequests ?? 0);
  if (extra)
    issues.push({
      severity: "warning",
      scope: "local",
      provider: providerId,
      code: "optional-provider-requests",
      path: "providerOptions." + providerId,
      message:
        "Optional discovery or enrichment can send public listing URLs to the provider and consume up to " +
        extra +
        " additional paid requests within the same budgets. Retrieval runs first.",
    });
}
function buildProviderPlanValidation(params: {
  readonly providerId: string;
  readonly input: AgentSearchInput;
  readonly boundedPolicy: ExecutionPolicy;
  readonly adapter: ReturnType<typeof createPlannerAdapter>;
  readonly issues: ValidationIssue[];
}): {
  readonly plan?: ProviderPlanValidation;
  readonly issues: ValidationIssue[];
} {
  const { providerId, input, boundedPolicy, adapter, issues } = params;
  const pushdown = planFilterPushdown(
    input.filters ?? {},
    adapter.capabilities,
  );
  let plannedUnits = 1;
  let strategy: string | undefined;
  let configuredScopes: string[] | undefined;

  if (adapter.planExecution) {
    try {
      const plan = validateProviderExecutionPlan(
        adapter.planExecution({
          queries: [{ text: input.query, filters: pushdown.upstream }],
          maxUnits: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
        }),
        EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
      );
      plannedUnits = plan.units.length;
      strategy = plan.strategy;
      configuredScopes = plan.groups ? [...plan.groups] : undefined;
    } catch (error) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-execution-plan",
        provider: providerId,
        message:
          error instanceof Error
            ? error.message
            : `Failed to plan execution for '${providerId}'.`,
      });
      return { issues };
    }
  }

  const effectiveBudget = Object.hasOwn(
    boundedPolicy.providerBudgets,
    providerId,
  )
    ? boundedPolicy.providerBudgets[providerId]!
    : boundedPolicy.requestBudget;
  warnOptionalRequests(adapter, issues);
  appendBudgetIssues({
    providerId,
    plannedUnits,
    effectiveBudget,
    configuredScopes,
    hasLlm: Boolean(input.llm),
    issues,
  });
  return {
    issues,
    plan: {
      id: providerId,
      ...(strategy ? { strategy } : {}),
      ...(configuredScopes ? { configuredScopes } : {}),
      plannedUnits,
      effectiveBudget,
      budgetSufficient: effectiveBudget >= plannedUnits,
      upstreamFilters: Object.keys(
        pushdown.upstream,
      ) as ProviderPlanValidation["upstreamFilters"],
      localOnlyFilters: pushdown.localOnly,
      unsupportedLocalOnlyFilters: pushdown.unsupportedLocalOnly,
      withheldForRecallFilters: pushdown.withheldForRecall,
      filterModes: pushdown.filterModes,
    },
  };
}

function planSingleProvider(params: {
  readonly providerId: string;
  readonly input: AgentSearchInput;
  readonly boundedPolicy: ExecutionPolicy;
  readonly providerOpts: Record<string, unknown> | undefined;
  readonly maxPageSize: number;
  readonly secrets: readonly string[];
}): {
  readonly plan?: ProviderPlanValidation;
  readonly issues: ValidationIssue[];
} {
  const { providerId, input, boundedPolicy } = params;
  const ceilingIssues = validateHostedProviderOptionCeilings(
    providerId,
    params.providerOpts,
    params.maxPageSize,
  );
  if (ceilingIssues.some((i) => i.severity === "error")) {
    return { issues: ceilingIssues };
  }
  const issues: ValidationIssue[] = [...ceilingIssues];
  let adapter;
  try {
    adapter = createPlannerAdapter(providerId, params.providerOpts);
  } catch (error) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "invalid-provider-options",
      path: `providerOptions.${providerId}`,
      provider: providerId,
      message:
        error instanceof Error
          ? redactSecretText(error.message, params.secrets)
          : `Invalid options for '${providerId}'.`,
    });
    return { issues };
  }
  return buildProviderPlanValidation({
    providerId,
    input,
    boundedPolicy,
    adapter,
    issues,
  });
}

export function planSelectedProviders(params: {
  readonly input: AgentSearchInput;
  readonly selectedProviders: readonly string[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly boundedPolicy: ExecutionPolicy;
  readonly hostBounds: AgentHostBounds;
  readonly executionMode: string;
  readonly secrets: readonly string[];
}): PlannedProvidersSummary {
  const providerPlans: ProviderPlanValidation[] = [];
  const issues: ValidationIssue[] = [];
  let totalPlannedUnits = 0;

  for (const providerId of params.selectedProviders) {
    if (
      findBlockedProvider(providerId) ||
      !findBuiltInProvider(providerId) ||
      (params.executionMode === "fixture" && providerId !== "mock")
    ) {
      continue;
    }
    const planned = planSingleProvider({
      providerId,
      input: params.input,
      boundedPolicy: params.boundedPolicy,
      providerOpts: params.mergedOptions[providerId]?.options,
      maxPageSize: params.hostBounds.maxProviderPageSize,
      secrets: params.secrets,
    });
    issues.push(...planned.issues);
    if (planned.plan) {
      totalPlannedUnits += planned.plan.plannedUnits;
      providerPlans.push(planned.plan);
    }
  }

  const effectiveTotalBudget = params.boundedPolicy.totalRequestBudget;
  const totalBudgetSufficient =
    effectiveTotalBudget === undefined ||
    effectiveTotalBudget >= totalPlannedUnits;
  if (!totalBudgetSufficient && effectiveTotalBudget !== undefined) {
    issues.push({
      severity: "warning",
      scope: "local",
      code: "budget-conflict",
      path: "execution.totalRequestBudget",
      message: `Total planned units (${totalPlannedUnits}) exceed effective totalRequestBudget (${effectiveTotalBudget}). Some providers or scopes will be skipped.`,
    });
  } else if (
    params.input.llm &&
    effectiveTotalBudget !== undefined &&
    totalPlannedUnits * 3 > effectiveTotalBudget
  ) {
    issues.push({
      severity: "warning",
      scope: "local",
      code: "expansion-budget-shortfall",
      path: "execution.totalRequestBudget",
      message: `Query expansion can multiply total planned units up to ${totalPlannedUnits * 3}, exceeding effective totalRequestBudget (${effectiveTotalBudget}).`,
    });
  }
  return { providerPlans, totalPlannedUnits, totalBudgetSufficient, issues };
}
