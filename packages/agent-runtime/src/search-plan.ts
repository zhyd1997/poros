import type { ExecutionPolicy } from "@workspace/core";
import { GatewayClientError } from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { LlmRuntimeConfig, ProviderConfigEntry } from "./assembly.js";
import { AgentRuntimeError } from "./config.js";
import {
  mapGatewayClientError,
  mapLifecycleInterruption,
} from "./error-mapping.js";
import {
  validateLocalLlmAndBuildConfig,
  validateProviderKeyMaps,
  validateResponseAndVerification,
  validateSelectedProviderIds,
} from "./input-validation.js";
import { validatePolicyAgainstBounds, type AgentHostBounds } from "./limits.js";
import type { OperationContext } from "./operation-context.js";
import { evaluateGatewayCapabilities } from "./gateway-planner.js";
import {
  planSelectedProviders,
  resolveDefaultProviderTimeouts,
  resolveEffectiveBounds,
} from "./policy-planner.js";
import { resolveExecutionProfile } from "./profile-selection.js";
import type {
  AgentSearchInput,
  ExecutionMode,
  ProviderPlanValidation,
  ValidationIssue,
} from "./schemas.js";

export interface InternalSearchPlan {
  readonly normalizedInput: AgentSearchInput & { providers: string[] };
  readonly selectedProviders: string[];
  readonly mergedOptions: Record<string, ProviderConfigEntry>;
  readonly llmConfig?: LlmRuntimeConfig;
  readonly effectiveBounds: AgentHostBounds;
  readonly policy: ExecutionPolicy;
  readonly effectiveProviderPageSize?: number;
  readonly effectiveTimeoutMs: number;
  readonly effectiveProviderTimeouts?: Record<string, number>;
  readonly effectiveMaxResponseBytes?: number;
  readonly providerPlans: ProviderPlanValidation[];
  readonly totalPlannedUnits: number;
  readonly totalBudgetSufficient: boolean;
  readonly gatewayValidated: boolean;
  readonly gatewaySkippedReason?: string;
  readonly gatewayCompatibility?: {
    readonly compatible: boolean;
    readonly clientMinContractVersion: string;
    readonly serverContractVersion: string;
    readonly reason?: string;
  };
  readonly issues: ValidationIssue[];
}

export interface CreateSearchPlanParams {
  readonly parsedInput: AgentSearchInput;
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly directEnv?: Readonly<Record<string, string | undefined>>;
  readonly directLlmOptions?: Record<string, unknown>;
  readonly fixtureLlmQueries?: Readonly<Record<string, string[]>>;
  readonly checkGateway: boolean;
  readonly fetchGatewayCapabilities: boolean;
  readonly op: OperationContext;
  readonly initialIssues?: readonly ValidationIssue[];
}

function mergeProviderOptions(
  defaultProviderOptions:
    | Readonly<Record<string, Record<string, unknown>>>
    | undefined,
  inputOptions: Readonly<Record<string, Record<string, unknown>>> | undefined,
): Record<string, ProviderConfigEntry> {
  const merged: Record<string, ProviderConfigEntry> = {};
  for (const [id, opts] of Object.entries(defaultProviderOptions ?? {})) {
    merged[id] = { enabled: true, options: { ...opts } };
  }
  for (const [id, opts] of Object.entries(inputOptions ?? {})) {
    merged[id] = {
      enabled: true,
      options: { ...merged[id]?.options, ...opts },
    };
  }
  return merged;
}

export async function createSearchPlan(
  params: CreateSearchPlanParams,
): Promise<InternalSearchPlan> {
  const { executionMode, hostBounds, op } = params;
  const issues: ValidationIssue[] = [...(params.initialIssues ?? [])];
  const normalizedInput = await resolveExecutionProfile({
    input: params.parsedInput,
    executionMode,
    hostBounds,
    defaultProviderOptions: params.defaultProviderOptions,
    directEnv: params.directEnv,
    checkGateway: params.checkGateway,
    op,
  });
  const selectedProviders = [...new Set(normalizedInput.providers)];

  issues.push(
    ...validateSelectedProviderIds(
      selectedProviders,
      executionMode,
      hostBounds.maxProviders,
    ),
  );
  const { issues: policyIssues, boundedPolicy } = validatePolicyAgainstBounds(
    normalizedInput.execution,
    hostBounds,
  );
  issues.push(...policyIssues);
  issues.push(...validateProviderKeyMaps(normalizedInput, selectedProviders));
  issues.push(...validateResponseAndVerification(normalizedInput, hostBounds));

  const llmResult = validateLocalLlmAndBuildConfig({
    input: normalizedInput,
    executionMode,
    allowLlmExpansion: hostBounds.allowLlmExpansion,
    directLlmOptions: params.directLlmOptions,
    fixtureLlmQueries: params.fixtureLlmQueries,
  });
  issues.push(...llmResult.issues);

  const mergedOptions = mergeProviderOptions(
    params.defaultProviderOptions,
    normalizedInput.providerOptions,
  );
  const planned = planSelectedProviders({
    input: normalizedInput,
    selectedProviders,
    mergedOptions,
    boundedPolicy,
    hostBounds,
    executionMode,
    secrets: op.secrets,
  });
  issues.push(...planned.issues);

  const gatewayState = await resolveGatewayValidationState({
    input: normalizedInput,
    selectedProviders,
    mergedOptions,
    boundedPolicy,
    hostBounds,
    executionMode,
    checkGateway: params.checkGateway,
    fetchGatewayCapabilities: params.fetchGatewayCapabilities,
    existingIssues: issues,
    op,
  });
  issues.push(...gatewayState.issues);

  const effectiveBounds = resolveEffectiveBounds(
    hostBounds,
    gatewayState.capabilities,
  );
  const effectiveProviderTimeouts = resolveDefaultProviderTimeouts(
    selectedProviders,
    normalizedInput.execution,
    { ...boundedPolicy, timeoutMs: gatewayState.effectiveTimeoutMs },
    effectiveBounds,
  );
  const policy: ExecutionPolicy = effectiveProviderTimeouts
    ? { ...boundedPolicy, providerTimeouts: effectiveProviderTimeouts }
    : boundedPolicy;

  return {
    normalizedInput,
    selectedProviders,
    mergedOptions,
    ...(llmResult.llmConfig ? { llmConfig: llmResult.llmConfig } : {}),
    effectiveBounds,
    policy,
    ...(gatewayState.effectiveProviderPageSize !== undefined
      ? { effectiveProviderPageSize: gatewayState.effectiveProviderPageSize }
      : {}),
    effectiveTimeoutMs: gatewayState.effectiveTimeoutMs,
    ...(effectiveProviderTimeouts ? { effectiveProviderTimeouts } : {}),
    ...(normalizedInput.response?.maxResponseBytes !== undefined
      ? {
          effectiveMaxResponseBytes: Math.min(
            normalizedInput.response.maxResponseBytes,
            hostBounds.maxResponseBytes,
          ),
        }
      : {}),
    providerPlans: planned.providerPlans,
    totalPlannedUnits: planned.totalPlannedUnits,
    totalBudgetSufficient: planned.totalBudgetSufficient,
    gatewayValidated: gatewayState.gatewayValidated,
    ...(gatewayState.gatewaySkippedReason
      ? { gatewaySkippedReason: gatewayState.gatewaySkippedReason }
      : {}),
    ...(gatewayState.gatewayCompatibility
      ? { gatewayCompatibility: gatewayState.gatewayCompatibility }
      : {}),
    issues,
  };
}

async function resolveGatewayValidationState(params: {
  readonly input: AgentSearchInput;
  readonly selectedProviders: readonly string[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly boundedPolicy: ExecutionPolicy;
  readonly hostBounds: AgentHostBounds;
  readonly executionMode: ExecutionMode;
  readonly checkGateway: boolean;
  readonly fetchGatewayCapabilities: boolean;
  readonly existingIssues: readonly ValidationIssue[];
  readonly op: OperationContext;
}) {
  const { executionMode, checkGateway, boundedPolicy, op } = params;
  if (executionMode !== "gateway") {
    return {
      gatewayValidated: false,
      gatewaySkippedReason: `Running in ${executionMode} mode; Gateway capability validation does not apply.`,
      capabilities: undefined as CapabilitiesResponse | undefined,
      gatewayCompatibility: undefined,
      effectiveProviderPageSize: boundedPolicy.providerPageSize,
      effectiveTimeoutMs: boundedPolicy.timeoutMs,
      issues: [] as ValidationIssue[],
    };
  }
  if (!checkGateway) {
    return {
      gatewayValidated: false,
      gatewaySkippedReason:
        "Gateway validation disabled by checkGateway=false.",
      capabilities: undefined as CapabilitiesResponse | undefined,
      gatewayCompatibility: undefined,
      effectiveProviderPageSize: boundedPolicy.providerPageSize,
      effectiveTimeoutMs: boundedPolicy.timeoutMs,
      issues: [
        {
          severity: "warning" as const,
          scope: "gateway" as const,
          code: "gateway-validation-skipped",
          message:
            "Gateway authorization and limits were not checked because checkGateway=false; request is only locally validated.",
        },
      ],
    };
  }
  try {
    const capabilities = params.fetchGatewayCapabilities
      ? await op.getCapabilities()
      : op.peekCapabilities();
    if (!capabilities) {
      return {
        gatewayValidated: false,
        gatewaySkippedReason: undefined,
        capabilities: undefined,
        gatewayCompatibility: undefined,
        effectiveProviderPageSize: boundedPolicy.providerPageSize,
        effectiveTimeoutMs: boundedPolicy.timeoutMs,
        issues: [] as ValidationIssue[],
      };
    }
    const evaluated = evaluateGatewayCapabilities({
      input: params.input,
      selectedProviders: params.selectedProviders,
      mergedOptions: params.mergedOptions,
      boundedPolicy,
      hostBounds: params.hostBounds,
      existingIssues: params.existingIssues,
      capabilities,
    });
    return {
      gatewayValidated: true,
      gatewaySkippedReason: undefined,
      capabilities,
      gatewayCompatibility: evaluated.compatibility,
      effectiveProviderPageSize: evaluated.effectiveProviderPageSize,
      effectiveTimeoutMs: evaluated.effectiveTimeoutMs,
      issues: evaluated.issues,
    };
  } catch (error) {
    const interrupted = mapLifecycleInterruption(
      error,
      op.lifecycle,
      op.callContext?.signal,
      {
        cancelled: "Validation was cancelled.",
        timeout: "Validation exceeded configured lifecycle deadline.",
      },
    );
    if (interrupted) throw interrupted;
    const mapped =
      error instanceof AgentRuntimeError
        ? error
        : error instanceof GatewayClientError
          ? mapGatewayClientError(error, op.secrets)
          : new AgentRuntimeError({
              code: "GATEWAY_UNAVAILABLE",
              message: "Unable to reach Poros Gateway for validation.",
            });
    return {
      gatewayValidated: false,
      gatewaySkippedReason: mapped.message,
      capabilities: undefined,
      gatewayCompatibility: undefined,
      effectiveProviderPageSize: boundedPolicy.providerPageSize,
      effectiveTimeoutMs: boundedPolicy.timeoutMs,
      issues: [
        {
          severity: "error" as const,
          scope: "gateway" as const,
          code: mapped.code.toLowerCase().replace(/_/g, "-"),
          message: mapped.message,
        },
      ],
    };
  }
}
