import { GatewayClientError } from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { AgentRuntimeError } from "./config.js";
import {
  resolveDefaultProviderTimeouts,
  resolveEffectiveBounds,
} from "./execution-bounds.js";
import { mapGatewayClientError } from "./gateway-errors.js";
import {
  collectForbiddenInputIssues,
  collectSelectionIssues,
  MAX_VALIDATION_INPUT_BYTES,
  measureValidationPayloadBytes,
  parseSearchCandidate,
} from "./input-validation.js";
import type { AgentHostBounds } from "./limits.js";
import { validatePolicyAgainstBounds } from "./limits.js";
import {
  createRequestLifecycle,
  isAbortError,
  isTimeoutError,
} from "./lifecycle.js";
import type { OperationContext } from "./operation-context.js";
import { mergeProviderOptions } from "./provider-eligibility.js";
import {
  collectTotalBudgetIssues,
  inspectGatewayCapabilities,
  planProviderScopes,
} from "./search-planning.js";
import {
  AGENT_SCHEMA_VERSION,
  validateRequestResultSchema,
  type AgentSearchInput,
  type ExecutionMode,
  type ValidateRequestResult,
  type ValidationIssue,
} from "./schemas.js";

export interface ValidateAgentRequestParams {
  readonly rawInput: unknown;
  readonly context?: {
    readonly signal?: AbortSignal;
    readonly deadlineAtMs?: number;
    readonly gatewayCapabilities?: CapabilitiesResponse;
  };
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly secrets: readonly string[];
  readonly defaultProviderOptions?: Readonly<
    Record<string, Record<string, unknown>>
  >;
  readonly nowMs: () => number;
  readonly createOperation: () => OperationContext | undefined;
  readonly profile: (
    input: AgentSearchInput,
    checkGateway: boolean,
    operation: OperationContext | undefined,
  ) => Promise<AgentSearchInput>;
}

export async function validateAgentRequest(
  params: ValidateAgentRequestParams,
): Promise<ValidateRequestResult> {
  const issues: ValidationIssue[] = [];
  const { rawInput, context, executionMode, hostBounds, secrets } = params;

  const byteLength = measureValidationPayloadBytes(rawInput);
  if (byteLength === null) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "invalid-schema",
      message: "Request input must be JSON-serializable.",
    });
  } else if (byteLength > MAX_VALIDATION_INPUT_BYTES) {
    return validateRequestResultSchema.parse({
      schemaVersion: AGENT_SCHEMA_VERSION,
      valid: false,
      executionMode,
      validationScope: {
        local: true,
        gateway: false,
        gatewaySkippedReason: "Local validation failed due to payload size.",
      },
      issues: [
        {
          severity: "error",
          scope: "local",
          code: "payload-too-large",
          message: `Validation payload exceeds maximum size (${MAX_VALIDATION_INPUT_BYTES} bytes).`,
        },
      ],
    });
  }

  const rawRecord =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const checkGateway = rawRecord.checkGateway !== false;
  const candidate: Record<string, unknown> = { ...rawRecord };
  delete candidate.checkGateway;

  issues.push(...collectForbiddenInputIssues(candidate));

  const parsed = parseSearchCandidate(candidate, secrets);
  if (!parsed.ok) {
    issues.push(...parsed.issues);
    return validateRequestResultSchema.parse({
      schemaVersion: AGENT_SCHEMA_VERSION,
      valid: false,
      executionMode,
      validationScope: {
        local: true,
        gateway: false,
        gatewaySkippedReason:
          "Skipped Gateway validation because local schema validation failed.",
      },
      issues,
    });
  }

  const operation = params.createOperation();
  try {
    let input: AgentSearchInput;
    try {
      input = await params.profile(parsed.input, checkGateway, operation);
    } catch (error) {
      if (
        !(error instanceof AgentRuntimeError) ||
        ["REQUEST_CANCELLED", "REQUEST_TIMEOUT"].includes(error.code)
      ) {
        throw error;
      }
      return validateRequestResultSchema.parse({
        schemaVersion: AGENT_SCHEMA_VERSION,
        valid: false,
        executionMode,
        validationScope: { local: true, gateway: false },
        issues: [
          {
            severity: "error",
            scope: "local",
            path: "profile",
            code: error.code.toLowerCase(),
            message: error.message,
          },
        ],
      });
    }

    const uniqueProviders = [...new Set(input.providers)];
    if (uniqueProviders.length > hostBounds.maxProviders) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "limit-exceeded",
        path: "providers",
        message: `Selected provider count (${uniqueProviders.length}) exceeds host limit (${hostBounds.maxProviders}).`,
      });
    }

    const { issues: policyIssues, boundedPolicy } = validatePolicyAgainstBounds(
      input.execution,
      hostBounds,
    );
    issues.push(...policyIssues);
    issues.push(
      ...collectSelectionIssues({
        input,
        uniqueProviders,
        hostBounds,
        executionMode,
      }),
    );

    const mergedOptions = mergeProviderOptions(
      params.defaultProviderOptions,
      input.providerOptions,
    );
    const planned = planProviderScopes({
      input,
      uniqueProviders,
      mergedOptions,
      boundedPolicy,
      executionMode,
      hostBounds,
      secrets,
    });
    issues.push(...planned.issues);
    const totals = collectTotalBudgetIssues({
      input,
      boundedPolicy,
      totalPlannedUnits: planned.totalPlannedUnits,
    });
    issues.push(...totals.issues);

    let gatewayValidated = false;
    let gatewaySkippedReason: string | undefined;
    let effectiveProviderPageSize = boundedPolicy.providerPageSize;
    let effectiveTimeoutMs = boundedPolicy.timeoutMs;
    let validatedGatewayCaps: CapabilitiesResponse | undefined;
    let gatewayCompatibility:
      | {
          compatible: boolean;
          clientMinContractVersion: string;
          serverContractVersion: string;
          reason?: string;
        }
      | undefined;

    if (executionMode !== "gateway") {
      gatewaySkippedReason = `Running in ${executionMode} mode; Gateway capability validation does not apply.`;
    } else if (!checkGateway) {
      gatewaySkippedReason =
        "Gateway validation disabled by checkGateway=false.";
      issues.push({
        severity: "warning",
        scope: "gateway",
        code: "gateway-validation-skipped",
        message:
          "Gateway authorization and limits were not checked because checkGateway=false; request is only locally validated.",
      });
    } else {
      const lifecycle =
        operation?.lifecycle ??
        createRequestLifecycle({
          signal: context?.signal,
          deadlineAtMs: context?.deadlineAtMs,
          deadlineMs: hostBounds.maxDeadlineMs,
          now: params.nowMs,
        });
      try {
        const capabilities =
          operation?.peekCapabilities() ??
          context?.gatewayCapabilities ??
          (await operation?.getCapabilities());
        if (!capabilities) {
          throw new AgentRuntimeError({
            code: "GATEWAY_UNAVAILABLE",
            message: "Unable to reach Poros Gateway for validation.",
            retryable: true,
          });
        }
        const inspected = inspectGatewayCapabilities({
          input,
          uniqueProviders,
          mergedOptions,
          hostBounds,
          boundedPolicy,
          capabilities,
          existingIssues: issues,
        });
        issues.push(...inspected.issues);
        gatewayValidated = inspected.gatewayValidated;
        validatedGatewayCaps = inspected.validatedGatewayCaps;
        gatewayCompatibility = inspected.gatewayCompatibility;
        effectiveProviderPageSize = inspected.effectiveProviderPageSize;
        effectiveTimeoutMs = inspected.effectiveTimeoutMs;
      } catch (error) {
        if (lifecycle.isCallerCancelled()) {
          throw new AgentRuntimeError({
            code: "REQUEST_CANCELLED",
            message: "Validation was cancelled.",
            status: 408,
          });
        }
        if (lifecycle.isTimedOut() || isTimeoutError(error, lifecycle)) {
          throw new AgentRuntimeError({
            code: "REQUEST_TIMEOUT",
            message: "Validation exceeded configured lifecycle deadline.",
            status: 504,
          });
        }
        if (isAbortError(error, context?.signal)) {
          throw new AgentRuntimeError({
            code: "REQUEST_CANCELLED",
            message: "Validation was cancelled.",
            status: 408,
          });
        }
        const mapped =
          error instanceof AgentRuntimeError
            ? error
            : error instanceof GatewayClientError
              ? mapGatewayClientError(error, secrets)
              : new AgentRuntimeError({
                  code: "GATEWAY_UNAVAILABLE",
                  message: "Unable to reach Poros Gateway for validation.",
                });
        gatewaySkippedReason = mapped.message;
        issues.push({
          severity: "error",
          scope: "gateway",
          code: mapped.code.toLowerCase().replace(/_/g, "-"),
          message: mapped.message,
        });
      } finally {
        if (!operation) lifecycle.dispose();
      }
    }

    const effectiveValidationBounds = resolveEffectiveBounds(
      hostBounds,
      validatedGatewayCaps,
    );
    const effectiveProviderTimeouts = resolveDefaultProviderTimeouts(
      uniqueProviders,
      input.execution,
      { ...boundedPolicy, timeoutMs: effectiveTimeoutMs },
      effectiveValidationBounds,
    );
    const effectiveMaxResponseBytes =
      input.response?.maxResponseBytes !== undefined
        ? Math.min(input.response.maxResponseBytes, hostBounds.maxResponseBytes)
        : undefined;

    const hasError = issues.some((issue) => issue.severity === "error");

    return validateRequestResultSchema.parse({
      schemaVersion: AGENT_SCHEMA_VERSION,
      valid: !hasError,
      executionMode,
      validationScope: {
        local: true,
        gateway: gatewayValidated,
        ...(gatewaySkippedReason ? { gatewaySkippedReason } : {}),
      },
      issues,
      planSummary: {
        providers: planned.providerPlans,
        totalPlannedUnits: planned.totalPlannedUnits,
        ...(totals.effectiveTotalBudget !== undefined
          ? { effectiveTotalBudget: totals.effectiveTotalBudget }
          : {}),
        totalBudgetSufficient: totals.totalBudgetSufficient,
      },
      effectiveLimits: {
        concurrency: boundedPolicy.concurrency,
        maxResults: boundedPolicy.maxResults,
        ...(boundedPolicy.maxCandidates !== undefined
          ? { maxCandidates: boundedPolicy.maxCandidates }
          : {}),
        ...(effectiveProviderPageSize !== undefined
          ? { providerPageSize: effectiveProviderPageSize }
          : {}),
        requestBudget: boundedPolicy.requestBudget,
        ...(boundedPolicy.totalRequestBudget !== undefined
          ? { totalRequestBudget: boundedPolicy.totalRequestBudget }
          : {}),
        retries: boundedPolicy.retries,
        timeoutMs: effectiveTimeoutMs,
        ...(effectiveProviderTimeouts
          ? { providerTimeouts: effectiveProviderTimeouts }
          : {}),
        deadlineMs: boundedPolicy.deadlineMs,
        ...(effectiveMaxResponseBytes !== undefined
          ? { maxResponseBytes: effectiveMaxResponseBytes }
          : {}),
        ...(input.response?.projection
          ? { projection: input.response.projection }
          : {}),
      },
      ...(gatewayCompatibility ? { gatewayCompatibility } : {}),
    });
  } finally {
    operation?.dispose();
  }
}
