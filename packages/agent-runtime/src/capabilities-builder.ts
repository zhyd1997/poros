import {
  EXECUTION_LIMITS,
  employmentType,
  executionProfileSchema,
  rankingCriterionSchema,
  rankingModeSchema,
  unknownPolicySchema,
  upstreamFilterKeySchema,
} from "@workspace/core";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { webSearchScopeSchema } from "@workspace/providers";
import type { AgentRuntimeError } from "./config.js";
import { classifyValidationIssueForSearch } from "./issue-classification.js";
import type { AgentHostBounds } from "./limits.js";
import { computeEffectiveProviderMaxTimeouts } from "./operation-context.js";
import { buildProfilePresets } from "./profile-selection.js";
import {
  RECOMMENDED_RESPONSE_BYTE_BUDGETS,
  responseProjectionSchema,
} from "./projection.js";
import {
  AGENT_SCHEMA_VERSION,
  validateRequestResultSchema,
  type AgentCapabilitiesResult,
  type ExecutionMode,
  type ValidateRequestResult,
  type ValidationIssue,
} from "./schemas.js";
import type { InternalSearchPlan } from "./search-plan.js";

const RUNTIME_TOOLS: AgentCapabilitiesResult["tools"] = [
  {
    name: "poros_search",
    readOnly: true,
    consumesUpstreamCredits: true,
    description:
      "Execute a bounded, deterministic multi-provider job search via Poros Core.",
  },
  {
    name: "poros_list_providers",
    readOnly: true,
    consumesUpstreamCredits: false,
    description:
      "List supported, authorized, configured, and blocked search providers without live upstream requests.",
  },
  {
    name: "poros_validate_request",
    readOnly: true,
    consumesUpstreamCredits: false,
    description:
      "Validate a search request, provider options, execution limits, and scope-to-budget fit without spending credits.",
  },
  {
    name: "poros_get_capabilities",
    readOnly: true,
    consumesUpstreamCredits: false,
    description:
      "Return Poros version, supported schemas, filters, ranking preferences, execution limits, and auth requirements.",
  },
];

export function buildCapabilitiesResult(params: {
  readonly version: string;
  readonly executionMode: ExecutionMode;
  readonly availableExecutionModes: readonly ExecutionMode[];
  readonly hostBounds: AgentHostBounds;
  readonly authMetadata?: Readonly<AgentCapabilitiesResult["authentication"]>;
  readonly gatewayCapabilities?: CapabilitiesResponse;
}): AgentCapabilitiesResult {
  const {
    executionMode,
    hostBounds,
    gatewayCapabilities: gatewayCaps,
  } = params;
  const authentication = params.authMetadata ?? {
    oauthSupported: false,
    oauthExtensionBoundary:
      executionMode === "gateway"
        ? "The runtime uses a Bearer token from its environment to authenticate with the Gateway."
        : `Local ${executionMode} mode requires no MCP authentication.`,
    required: executionMode === "gateway",
    scheme: executionMode === "gateway" ? "bearer-token" : "none",
    credentialSource:
      executionMode === "gateway" ? "runtime-environment" : "none",
  };
  const effectiveProviderMaxTimeouts = computeEffectiveProviderMaxTimeouts(
    hostBounds,
    gatewayCaps,
  );
  const llmCap = gatewayCaps?.providers.find(
    (p) => p.id === "openai-compatible",
  );
  const queryExpansion =
    hostBounds.allowLlmExpansion &&
    (executionMode !== "gateway" ||
      !gatewayCaps ||
      Boolean(llmCap?.available && llmCap.operations.includes("expand")));

  return {
    schemaVersion: AGENT_SCHEMA_VERSION,
    porosVersion: params.version,
    supportedSearchSchemaVersions: [1],
    profiles: buildProfilePresets(
      executionMode === "gateway"
        ? (gatewayCaps?.allowedProfiles ?? [])
        : executionProfileSchema.options,
      hostBounds,
    ),
    executionMode,
    availableExecutionModes: [...params.availableExecutionModes],
    responseProjections: [...responseProjectionSchema.options],
    recommendedResponseByteBudgets: [...RECOMMENDED_RESPONSE_BYTE_BUDGETS],
    filters: {
      supportedKeys: [...upstreamFilterKeySchema.options],
      employmentTypes: [...employmentType.options],
      unknownPolicies: [...unknownPolicySchema.options],
    },
    preferences: {
      rankingModes: [...rankingModeSchema.options],
      rankingCriteria: [...rankingCriterionSchema.options],
    },
    limits: {
      core: {
        maxProviders: EXECUTION_LIMITS.maxProviders,
        maxConcurrency: EXECUTION_LIMITS.maxConcurrency,
        maxResults: EXECUTION_LIMITS.maxResults,
        maxCandidates: EXECUTION_LIMITS.maxCandidates,
        maxPageSize: EXECUTION_LIMITS.maxPageSize,
        maxRequestBudget: EXECUTION_LIMITS.maxRequestBudget,
        maxTotalRequestBudget: EXECUTION_LIMITS.maxTotalRequestBudget,
        maxPlannedUnitsPerProvider: EXECUTION_LIMITS.maxPlannedUnitsPerProvider,
        maxTotalPlannedUnits: EXECUTION_LIMITS.maxTotalPlannedUnits,
        maxRetries: EXECUTION_LIMITS.maxRetries,
        maxTimeoutMs: EXECUTION_LIMITS.maxTimeoutMs,
        maxProviderTimeoutMs: EXECUTION_LIMITS.maxTimeoutMs,
        maxDeadlineMs: EXECUTION_LIMITS.maxDeadlineMs,
      },
      hostBounds: {
        maxProviders: hostBounds.maxProviders,
        maxConcurrency: hostBounds.maxConcurrency,
        maxResults: hostBounds.maxResults,
        maxCandidates: hostBounds.maxCandidates,
        maxProviderPageSize: gatewayCaps
          ? Math.min(
              hostBounds.maxProviderPageSize,
              gatewayCaps.limits.maxPageSize,
            )
          : hostBounds.maxProviderPageSize,
        maxRequestBudget: hostBounds.maxRequestBudget,
        maxTotalRequestBudget: hostBounds.maxTotalRequestBudget,
        maxRetries: hostBounds.maxRetries,
        maxTimeoutMs: gatewayCaps
          ? Math.min(hostBounds.maxTimeoutMs, gatewayCaps.limits.maxTimeoutMs)
          : hostBounds.maxTimeoutMs,
        maxProviderTimeoutMs: hostBounds.maxProviderTimeoutMs,
        ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
          ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
          : {}),
        maxDeadlineMs: hostBounds.maxDeadlineMs,
        maxRequestBytes: hostBounds.maxRequestBytes,
        maxResponseBytes: hostBounds.maxResponseBytes,
      },
    },
    tools: RUNTIME_TOOLS,
    optionalFeatures: {
      queryExpansion,
      scopeAwareDiscovery: true,
      webDiscoveryScopes: [...webSearchScopeSchema.options],
      fixtureMode: params.availableExecutionModes.includes("fixture"),
      publicationVerification: hostBounds.allowPublicationVerification,
    },
    authentication,
  };
}

export function formatValidationResult(
  executionMode: ExecutionMode,
  plan: InternalSearchPlan,
): ValidateRequestResult {
  const hasError = plan.issues.some((issue) => issue.severity === "error");
  return validateRequestResultSchema.parse({
    schemaVersion: AGENT_SCHEMA_VERSION,
    valid: !hasError,
    executionMode,
    validationScope: {
      local: true,
      gateway: plan.gatewayValidated,
      ...(plan.gatewaySkippedReason
        ? { gatewaySkippedReason: plan.gatewaySkippedReason }
        : {}),
    },
    issues: plan.issues,
    planSummary: {
      providers: plan.providerPlans,
      totalPlannedUnits: plan.totalPlannedUnits,
      ...(plan.policy.totalRequestBudget !== undefined
        ? { effectiveTotalBudget: plan.policy.totalRequestBudget }
        : {}),
      totalBudgetSufficient: plan.totalBudgetSufficient,
    },
    effectiveLimits: {
      concurrency: plan.policy.concurrency,
      maxResults: plan.policy.maxResults,
      ...(plan.policy.maxCandidates !== undefined
        ? { maxCandidates: plan.policy.maxCandidates }
        : {}),
      ...(plan.effectiveProviderPageSize !== undefined
        ? { providerPageSize: plan.effectiveProviderPageSize }
        : {}),
      requestBudget: plan.policy.requestBudget,
      ...(plan.policy.totalRequestBudget !== undefined
        ? { totalRequestBudget: plan.policy.totalRequestBudget }
        : {}),
      retries: plan.policy.retries,
      timeoutMs: plan.effectiveTimeoutMs,
      ...(plan.effectiveProviderTimeouts
        ? { providerTimeouts: plan.effectiveProviderTimeouts }
        : {}),
      deadlineMs: plan.policy.deadlineMs,
      ...(plan.effectiveMaxResponseBytes !== undefined
        ? { maxResponseBytes: plan.effectiveMaxResponseBytes }
        : {}),
      ...(plan.normalizedInput.response?.projection
        ? { projection: plan.normalizedInput.response.projection }
        : {}),
    },
    ...(plan.gatewayCompatibility
      ? { gatewayCompatibility: plan.gatewayCompatibility }
      : {}),
  });
}

export function formatThrownValidationError(
  executionMode: ExecutionMode,
  error: AgentRuntimeError,
  serverContractVersion?: string,
): ValidateRequestResult {
  const isProtocol = error.code === "PROTOCOL_INCOMPATIBLE";
  return validateRequestResultSchema.parse({
    schemaVersion: AGENT_SCHEMA_VERSION,
    valid: false,
    executionMode,
    validationScope: { local: true, gateway: isProtocol },
    issues: [
      {
        severity: "error",
        scope: isProtocol ? "gateway" : "local",
        ...(isProtocol ? {} : { path: "profile" }),
        code: isProtocol ? "protocol-incompatible" : error.code.toLowerCase(),
        message: error.message,
      },
    ],
    ...(isProtocol
      ? {
          gatewayCompatibility: {
            compatible: false,
            clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
            serverContractVersion: serverContractVersion ?? "unknown",
            reason: error.message,
          },
        }
      : {}),
  });
}

export function throwIfFatalSearchIssue(
  issues: readonly ValidationIssue[],
  rawHasProfile: boolean,
): void {
  for (const issue of issues) {
    const decision = classifyValidationIssueForSearch(issue, rawHasProfile);
    if (decision.kind === "fatal") {
      throw decision.error;
    }
  }
}
