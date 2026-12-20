import {
  EXECUTION_LIMITS,
  planFilterPushdown,
  validateProviderExecutionPlan,
  type ExecutionPolicy,
} from "@workspace/core";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  isGatewayContractCompatible,
  redactSecretText,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { findBuiltInProvider } from "@workspace/providers";
import {
  createPlannerAdapter,
  findBlockedProvider,
  type LlmRuntimeConfig,
  type ProviderConfigEntry,
} from "./assembly.js";
import { AgentRuntimeError } from "./config.js";
import {
  resolveDefaultProviderTimeouts,
  resolveEffectiveBounds,
} from "./execution-bounds.js";
import type { AgentHostBounds } from "./limits.js";
import {
  validateHostedProviderOptionCeilings,
  validatePolicyAgainstBounds,
} from "./limits.js";
import { mergeProviderOptions } from "./provider-eligibility.js";
import type { SearchAuthorizationDecision, SearchPlan } from "./search-plan.js";
import type {
  AgentSearchInput,
  ExecutionMode,
  ProviderPlanValidation,
  ValidationIssue,
} from "./schemas.js";

export function planProviderScopes(params: {
  readonly input: AgentSearchInput;
  readonly uniqueProviders: readonly string[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly boundedPolicy: ExecutionPolicy;
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly secrets: readonly string[];
}): {
  readonly issues: ValidationIssue[];
  readonly providerPlans: ProviderPlanValidation[];
  readonly totalPlannedUnits: number;
} {
  const issues: ValidationIssue[] = [];
  const providerPlans: ProviderPlanValidation[] = [];
  let totalPlannedUnits = 0;

  for (const providerId of params.uniqueProviders) {
    const blocked = findBlockedProvider(providerId);
    if (blocked) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "blocked-provider",
        path: "providers",
        provider: providerId,
        message: blocked.reason,
      });
      continue;
    }

    const descriptor = findBuiltInProvider(providerId);
    if (!descriptor) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-provider",
        path: "providers",
        provider: providerId,
        message: `Unknown provider '${providerId}'.`,
      });
      continue;
    }

    if (params.executionMode === "fixture" && providerId !== "mock") {
      issues.push({
        severity: "error",
        scope: "local",
        code: "provider-unavailable",
        path: "providers",
        provider: providerId,
        message: `Provider '${providerId}' is disabled in offline fixture mode (use 'mock').`,
      });
      continue;
    }

    const providerOpts = params.mergedOptions[providerId]?.options;
    const ceilingIssues = validateHostedProviderOptionCeilings(
      providerId,
      providerOpts,
      params.hostBounds.maxProviderPageSize,
    );
    issues.push(...ceilingIssues);
    if (ceilingIssues.some((issue) => issue.severity === "error")) {
      continue;
    }

    let adapter;
    try {
      adapter = createPlannerAdapter(providerId, providerOpts);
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
      continue;
    }

    const pushdown = planFilterPushdown(
      params.input.filters ?? {},
      adapter.capabilities,
    );

    let plannedUnits = 1;
    let strategy: string | undefined;
    let configuredScopes: string[] | undefined;

    if (adapter.planExecution) {
      try {
        const plan = validateProviderExecutionPlan(
          adapter.planExecution({
            queries: [{ text: params.input.query, filters: pushdown.upstream }],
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
        continue;
      }
    }

    const effectiveBudget = Object.hasOwn(
      params.boundedPolicy.providerBudgets,
      providerId,
    )
      ? params.boundedPolicy.providerBudgets[providerId]!
      : params.boundedPolicy.requestBudget;
    const budgetSufficient = effectiveBudget >= plannedUnits;

    if (!budgetSufficient) {
      issues.push({
        severity: "warning",
        scope: "local",
        code: "scope-budget-shortfall",
        path: `execution.providerBudgets.${providerId}`,
        provider: providerId,
        message: `Provider '${providerId}' planned ${plannedUnits} execution units${configuredScopes ? ` across scopes [${configuredScopes.join(", ")}]` : ""}, but effective request budget is ${effectiveBudget}. Remaining units will be skipped with stopReason='budget'.`,
      });
    } else if (params.input.llm && plannedUnits * 3 > effectiveBudget) {
      issues.push({
        severity: "warning",
        scope: "local",
        code: "expansion-budget-shortfall",
        path: `execution.providerBudgets.${providerId}`,
        provider: providerId,
        message: `Query expansion can add up to 2 variants (up to ${plannedUnits * 3} units for '${providerId}'), exceeding effective request budget (${effectiveBudget}). Expanded variants beyond budget will be skipped with stopReason='budget'.`,
      });
    }

    totalPlannedUnits += plannedUnits;
    providerPlans.push({
      id: providerId,
      ...(strategy ? { strategy } : {}),
      ...(configuredScopes ? { configuredScopes } : {}),
      plannedUnits,
      effectiveBudget,
      budgetSufficient,
      upstreamFilters: Object.keys(
        pushdown.upstream,
      ) as ProviderPlanValidation["upstreamFilters"],
      localOnlyFilters: pushdown.localOnly,
      unsupportedLocalOnlyFilters: pushdown.unsupportedLocalOnly,
      withheldForRecallFilters: pushdown.withheldForRecall,
      filterModes: pushdown.filterModes,
    });
  }

  return { issues, providerPlans, totalPlannedUnits };
}

export function collectTotalBudgetIssues(params: {
  readonly input: AgentSearchInput;
  readonly boundedPolicy: ExecutionPolicy;
  readonly totalPlannedUnits: number;
}): {
  readonly issues: ValidationIssue[];
  readonly effectiveTotalBudget: number | undefined;
  readonly totalBudgetSufficient: boolean;
} {
  const issues: ValidationIssue[] = [];
  const effectiveTotalBudget = params.boundedPolicy.totalRequestBudget;
  const totalBudgetSufficient =
    effectiveTotalBudget === undefined ||
    effectiveTotalBudget >= params.totalPlannedUnits;

  if (!totalBudgetSufficient && effectiveTotalBudget !== undefined) {
    issues.push({
      severity: "warning",
      scope: "local",
      code: "budget-conflict",
      path: "execution.totalRequestBudget",
      message: `Total planned units (${params.totalPlannedUnits}) exceed effective totalRequestBudget (${effectiveTotalBudget}). Some providers or scopes will be skipped.`,
    });
  } else if (
    params.input.llm &&
    effectiveTotalBudget !== undefined &&
    params.totalPlannedUnits * 3 > effectiveTotalBudget
  ) {
    issues.push({
      severity: "warning",
      scope: "local",
      code: "expansion-budget-shortfall",
      path: "execution.totalRequestBudget",
      message: `Query expansion can multiply total planned units up to ${params.totalPlannedUnits * 3}, exceeding effective totalRequestBudget (${effectiveTotalBudget}).`,
    });
  }

  return { issues, effectiveTotalBudget, totalBudgetSufficient };
}

export interface GatewayValidationResult {
  readonly issues: ValidationIssue[];
  readonly gatewayValidated: boolean;
  readonly gatewaySkippedReason?: string;
  readonly effectiveProviderPageSize?: number;
  readonly effectiveTimeoutMs: number;
  readonly validatedGatewayCaps?: CapabilitiesResponse;
  readonly gatewayCompatibility?: {
    compatible: boolean;
    clientMinContractVersion: string;
    serverContractVersion: string;
    reason?: string;
  };
  readonly authorization: SearchAuthorizationDecision[];
}

export function inspectGatewayCapabilities(params: {
  readonly input: AgentSearchInput;
  readonly uniqueProviders: readonly string[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly hostBounds: AgentHostBounds;
  readonly boundedPolicy: ExecutionPolicy;
  readonly capabilities: CapabilitiesResponse;
  readonly existingIssues: readonly ValidationIssue[];
}): GatewayValidationResult {
  const issues: ValidationIssue[] = [];
  const authorization: SearchAuthorizationDecision[] = [];
  const compatibility = isGatewayContractCompatible({
    clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
    serverContractVersion: params.capabilities.contractVersion,
  });
  const gatewayCompatibility = {
    compatible: compatibility.compatible,
    clientMinContractVersion: compatibility.clientMinContractVersion,
    serverContractVersion: compatibility.serverContractVersion,
    ...(compatibility.reason ? { reason: compatibility.reason } : {}),
  };
  if (!compatibility.compatible) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "protocol-incompatible",
      message:
        compatibility.reason ??
        "Poros client is incompatible with the Gateway contract version.",
    });
  }
  const capMap = new Map(
    params.capabilities.providers.map((provider) => [provider.id, provider]),
  );

  for (const providerId of params.uniqueProviders) {
    if (findBlockedProvider(providerId) || !findBuiltInProvider(providerId)) {
      continue;
    }
    const cap = capMap.get(providerId);
    if (!cap || !cap.operations.includes("search")) {
      authorization.push({
        providerId,
        authorized: false,
        available: false,
        reason: `Principal '${params.capabilities.principalId}' is not authorized to search provider '${providerId}' on this Gateway.`,
      });
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "provider-unauthorized",
        path: "providers",
        provider: providerId,
        message: `Principal '${params.capabilities.principalId}' is not authorized to search provider '${providerId}' on this Gateway.`,
      });
    } else if (!cap.available) {
      authorization.push({
        providerId,
        authorized: true,
        available: false,
        reason:
          cap.unavailableReason ??
          `Provider '${providerId}' is unavailable in this Gateway environment.`,
      });
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "provider-unavailable",
        path: "providers",
        provider: providerId,
        message:
          cap.unavailableReason ??
          `Provider '${providerId}' is unavailable in this Gateway environment.`,
      });
    } else {
      authorization.push({
        providerId,
        authorized: true,
        available: true,
      });
    }
  }

  if (
    params.input.execution?.providerPageSize !== undefined &&
    params.input.execution.providerPageSize >
      params.capabilities.limits.maxPageSize
  ) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "limit-exceeded",
      path: "execution.providerPageSize",
      message: `providerPageSize (${params.input.execution.providerPageSize}) exceeds Gateway limit (${params.capabilities.limits.maxPageSize}).`,
    });
  }
  let effectiveProviderPageSize = params.boundedPolicy.providerPageSize;
  if (effectiveProviderPageSize !== undefined) {
    effectiveProviderPageSize = Math.min(
      effectiveProviderPageSize,
      params.capabilities.limits.maxPageSize,
    );
  }

  if (
    params.capabilities.limits.maxPageSize <
    params.hostBounds.maxProviderPageSize
  ) {
    for (const providerId of params.uniqueProviders) {
      if (findBlockedProvider(providerId) || !findBuiltInProvider(providerId)) {
        continue;
      }
      const gatewayCeilings = validateHostedProviderOptionCeilings(
        providerId,
        params.mergedOptions[providerId]?.options,
        params.capabilities.limits.maxPageSize,
      );
      for (const issue of gatewayCeilings) {
        const alreadyReported = [...params.existingIssues, ...issues].some(
          (existing) =>
            existing.path === issue.path && existing.code === issue.code,
        );
        if (!alreadyReported) {
          issues.push({ ...issue, scope: "gateway" });
        }
      }
    }
  }

  let effectiveTimeoutMs = params.boundedPolicy.timeoutMs;
  if (
    params.input.execution?.timeoutMs !== undefined &&
    params.input.execution.timeoutMs > params.capabilities.limits.maxTimeoutMs
  ) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "limit-exceeded",
      path: "execution.timeoutMs",
      message: `timeoutMs (${params.input.execution.timeoutMs}) exceeds Gateway limit (${params.capabilities.limits.maxTimeoutMs}).`,
    });
  }
  effectiveTimeoutMs = Math.min(
    effectiveTimeoutMs,
    params.capabilities.limits.maxTimeoutMs,
  );

  if (params.input.execution?.providerTimeouts) {
    for (const [providerId, timeoutMs] of Object.entries(
      params.input.execution.providerTimeouts,
    )) {
      const gwCeiling =
        params.capabilities.limits.providerMaxTimeoutMs?.[providerId] ??
        params.capabilities.limits.maxTimeoutMs;
      if (timeoutMs > gwCeiling) {
        issues.push({
          severity: "error",
          scope: "gateway",
          code: "limit-exceeded",
          path: `execution.providerTimeouts.${providerId}`,
          provider: providerId,
          message: `providerTimeouts.${providerId} (${timeoutMs} ms) exceeds Gateway limit (${gwCeiling} ms).`,
        });
      }
    }
  }

  if (params.input.llm && params.input.llm.provider === "openai-compatible") {
    const llmCap = capMap.get("openai-compatible");
    if (!llmCap || !llmCap.operations.includes("expand")) {
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "llm-unauthorized",
        path: "llm",
        message: "Principal is not authorized for Gateway query expansion.",
      });
    } else if (!llmCap.available) {
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "llm-unavailable",
        path: "llm",
        message:
          llmCap.unavailableReason ?? "Gateway query expansion is disabled.",
      });
    } else if (
      llmCap.allowedModels &&
      !llmCap.allowedModels.includes(params.input.llm.model)
    ) {
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "llm-model-not-allowed",
        path: "llm.model",
        message: `Model '${params.input.llm.model}' is not in the Gateway allowedModels list.`,
      });
    }
  }

  return {
    issues,
    gatewayValidated: true,
    effectiveProviderPageSize,
    effectiveTimeoutMs,
    validatedGatewayCaps: params.capabilities,
    gatewayCompatibility,
    authorization,
  };
}

export function assertSearchExecutable(params: {
  readonly input: AgentSearchInput;
  readonly uniqueProviders: readonly string[];
  readonly hostBounds: AgentHostBounds;
  readonly executionMode: ExecutionMode;
  readonly gatewayCaps?: CapabilitiesResponse;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly fixtureLlmQueries?: Readonly<Record<string, string[]>>;
  readonly directLlmOptions?: Record<string, unknown>;
}): SearchPlan {
  const { input, uniqueProviders, hostBounds, executionMode } = params;
  if (uniqueProviders.length > hostBounds.maxProviders) {
    throw new AgentRuntimeError({
      code: "LIMIT_EXCEEDED",
      message: `Selected provider count (${uniqueProviders.length}) exceeds host limit (${hostBounds.maxProviders}).`,
    });
  }

  for (const id of uniqueProviders) {
    const blocked = findBlockedProvider(id);
    if (blocked) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: blocked.reason,
      });
    }
    if (!findBuiltInProvider(id)) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Unknown provider '${id}'.`,
      });
    }
    if (executionMode === "fixture" && id !== "mock") {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Provider '${id}' is disabled in offline fixture mode (use 'mock').`,
      });
    }
  }

  for (const budgetProvider of Object.keys(
    input.execution?.providerBudgets ?? {},
  )) {
    if (!findBuiltInProvider(budgetProvider)) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Unknown provider '${budgetProvider}' in execution.providerBudgets.`,
      });
    }
  }
  for (const timeoutProvider of Object.keys(
    input.execution?.providerTimeouts ?? {},
  )) {
    if (!findBuiltInProvider(timeoutProvider)) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Unknown provider '${timeoutProvider}' in execution.providerTimeouts.`,
      });
    }
  }
  for (const optionProvider of Object.keys(input.providerOptions ?? {})) {
    if (!findBuiltInProvider(optionProvider)) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: `Unknown provider '${optionProvider}' in providerOptions.`,
      });
    }
  }

  if (
    input.response?.maxResponseBytes !== undefined &&
    input.response.maxResponseBytes > hostBounds.maxResponseBytes
  ) {
    throw new AgentRuntimeError({
      code: "LIMIT_EXCEEDED",
      message: `response.maxResponseBytes (${input.response.maxResponseBytes}) exceeds host limit (${hostBounds.maxResponseBytes}).`,
    });
  }
  if (input.verification?.enabled) {
    if (!hostBounds.allowPublicationVerification) {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message:
          "Public-page publication verification is disabled by host policy.",
      });
    }
    if (
      input.verification.maxRequests !== undefined &&
      input.verification.maxRequests > hostBounds.maxVerificationRequests
    ) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: `verification.maxRequests (${input.verification.maxRequests}) exceeds host limit (${hostBounds.maxVerificationRequests}).`,
      });
    }
  }

  const effectiveBounds = resolveEffectiveBounds(
    hostBounds,
    params.gatewayCaps,
  );
  const { issues: policyIssues, boundedPolicy } = validatePolicyAgainstBounds(
    input.execution,
    effectiveBounds,
  );
  const limitError = policyIssues.find((issue) => issue.severity === "error");
  if (limitError) {
    throw new AgentRuntimeError({
      code: "LIMIT_EXCEEDED",
      message: limitError.message,
    });
  }

  const resolvedProviderTimeouts = resolveDefaultProviderTimeouts(
    uniqueProviders,
    input.execution,
    boundedPolicy,
    effectiveBounds,
  );
  const policyWithProviderTimeouts: ExecutionPolicy = resolvedProviderTimeouts
    ? {
        ...boundedPolicy,
        providerTimeouts: resolvedProviderTimeouts,
      }
    : boundedPolicy;

  const mergedOptions = mergeProviderOptions(
    params.defaultProviderOptions,
    input.providerOptions,
  );
  for (const id of uniqueProviders) {
    const ceilingIssues = validateHostedProviderOptionCeilings(
      id,
      mergedOptions[id]?.options,
      effectiveBounds.maxProviderPageSize,
    );
    const firstCeilingError = ceilingIssues.find(
      (issue) => issue.severity === "error",
    );
    if (firstCeilingError) {
      throw new AgentRuntimeError({
        code: "LIMIT_EXCEEDED",
        message: firstCeilingError.message,
      });
    }
  }

  const llmConfig = resolveSearchLlmConfig({
    input,
    executionMode,
    hostBounds,
    gatewayCaps: params.gatewayCaps,
    fixtureLlmQueries: params.fixtureLlmQueries,
    directLlmOptions: params.directLlmOptions,
  });

  const authorization: SearchAuthorizationDecision[] = uniqueProviders.map(
    (providerId) => {
      if (!params.gatewayCaps) {
        return { providerId, authorized: true, available: true };
      }
      const cap = params.gatewayCaps.providers.find(
        (provider) => provider.id === providerId,
      );
      return {
        providerId,
        authorized: Boolean(cap?.operations.includes("search")),
        available: Boolean(cap?.available),
        ...(cap?.unavailableReason ? { reason: cap.unavailableReason } : {}),
      };
    },
  );

  return {
    input,
    selectedProviders: uniqueProviders,
    mergedOptions,
    providerPlans: [],
    totalPlannedUnits: 0,
    effectiveBounds,
    boundedPolicy: policyWithProviderTimeouts,
    ...(resolvedProviderTimeouts
      ? { providerTimeouts: resolvedProviderTimeouts }
      : {}),
    authorization,
    ...(input.response?.projection
      ? { projection: input.response.projection }
      : {}),
    issues: policyIssues,
    ...(params.gatewayCaps ? { gatewayCapabilities: params.gatewayCaps } : {}),
    ...(llmConfig ? { llmConfig } : {}),
  };
}

export function resolveSearchLlmConfig(params: {
  readonly input: AgentSearchInput;
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly gatewayCaps?: CapabilitiesResponse;
  readonly fixtureLlmQueries?: Readonly<Record<string, string[]>>;
  readonly directLlmOptions?: Record<string, unknown>;
}): LlmRuntimeConfig | undefined {
  const { input, executionMode, hostBounds } = params;
  if (!input.llm) return undefined;
  if (!hostBounds.allowLlmExpansion) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "Query expansion (llm) is disabled by host policy.",
    });
  }
  if (executionMode === "gateway") {
    if (input.llm.provider !== "openai-compatible") {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message:
          "Gateway mode only supports llm.provider = 'openai-compatible'.",
      });
    }
    if (params.gatewayCaps) {
      const llmCap = params.gatewayCaps.providers.find(
        (provider) => provider.id === "openai-compatible",
      );
      if (!llmCap || !llmCap.operations.includes("expand")) {
        throw new AgentRuntimeError({
          code: "AUTHORIZATION_FAILED",
          message: "Principal is not authorized for Gateway query expansion.",
          status: 403,
        });
      }
      if (!llmCap.available) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message:
            llmCap.unavailableReason ?? "Gateway query expansion is disabled.",
        });
      }
      if (
        llmCap.allowedModels &&
        !llmCap.allowedModels.includes(input.llm.model)
      ) {
        throw new AgentRuntimeError({
          code: "INVALID_INPUT",
          message: `Model '${input.llm.model}' is not in the Gateway allowedModels list.`,
        });
      }
    }
    return {
      provider: "openai-compatible",
      model: input.llm.model,
    };
  }
  if (executionMode === "fixture") {
    if (input.llm.provider !== "mock") {
      throw new AgentRuntimeError({
        code: "INVALID_INPUT",
        message: "Fixture mode only supports llm.provider = 'mock'.",
      });
    }
    return {
      provider: "mock",
      model: input.llm.model,
      queries: params.fixtureLlmQueries?.[input.llm.model] ?? [
        `${input.query} Remote`,
      ],
    };
  }
  return input.llm.provider === "mock"
    ? {
        provider: "mock",
        model: input.llm.model,
        queries: params.fixtureLlmQueries?.[input.llm.model] ?? [],
      }
    : {
        provider: "openai-compatible",
        model: input.llm.model,
        ...(params.directLlmOptions
          ? { options: params.directLlmOptions }
          : {}),
      };
}
