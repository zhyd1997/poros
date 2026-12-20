import {
  EXECUTION_LIMITS,
  employmentType,
  rankingCriterionSchema,
  rankingModeSchema,
  unknownPolicySchema,
  upstreamFilterKeySchema,
} from "@workspace/core";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { webSearchScopeSchema } from "@workspace/providers";
import { resolveEffectiveProviderMaxTimeouts } from "./execution-bounds.js";
import type { AgentHostBounds } from "./limits.js";
import { boundExecutionProfiles } from "./profile-selection.js";
import {
  RECOMMENDED_RESPONSE_BYTE_BUDGETS,
  responseProjectionSchema,
} from "./projection.js";
import {
  AGENT_SCHEMA_VERSION,
  type AgentCapabilitiesResult,
  type ExecutionMode,
} from "./schemas.js";
import { executionProfileSchema } from "@workspace/core";

export function buildAgentCapabilities(params: {
  readonly executionMode: ExecutionMode;
  readonly hostBounds: AgentHostBounds;
  readonly version: string;
  readonly availableExecutionModes?: readonly ExecutionMode[];
  readonly authMetadata?: AgentCapabilitiesResult["authentication"];
  readonly gatewayCapabilities?: CapabilitiesResponse;
}): AgentCapabilitiesResult {
  const availableExecutionModes: ExecutionMode[] =
    params.availableExecutionModes
      ? [...params.availableExecutionModes]
      : [params.executionMode];

  const authentication: AgentCapabilitiesResult["authentication"] =
    params.authMetadata ?? {
      oauthSupported: false,
      oauthExtensionBoundary:
        params.executionMode === "gateway"
          ? "The runtime uses a Bearer token from its environment to authenticate with the Gateway."
          : `Local ${params.executionMode} mode requires no MCP authentication.`,
      required: params.executionMode === "gateway",
      scheme: params.executionMode === "gateway" ? "bearer-token" : "none",
      credentialSource:
        params.executionMode === "gateway" ? "runtime-environment" : "none",
    };

  const gatewayCaps = params.gatewayCapabilities;
  const effectiveMaxPageSize = gatewayCaps
    ? Math.min(
        params.hostBounds.maxProviderPageSize,
        gatewayCaps.limits.maxPageSize,
      )
    : params.hostBounds.maxProviderPageSize;
  const effectiveMaxTimeoutMs = gatewayCaps
    ? Math.min(params.hostBounds.maxTimeoutMs, gatewayCaps.limits.maxTimeoutMs)
    : params.hostBounds.maxTimeoutMs;
  const effectiveProviderMaxTimeouts = resolveEffectiveProviderMaxTimeouts(
    params.hostBounds,
    gatewayCaps,
  );
  const llmCap = gatewayCaps?.providers.find(
    (provider) => provider.id === "openai-compatible",
  );
  const effectiveQueryExpansion =
    params.hostBounds.allowLlmExpansion &&
    (params.executionMode !== "gateway" ||
      !gatewayCaps ||
      Boolean(
        llmCap && llmCap.available && llmCap.operations.includes("expand"),
      ));

  return {
    schemaVersion: AGENT_SCHEMA_VERSION,
    porosVersion: params.version,
    supportedSearchSchemaVersions: [1],
    profiles: boundExecutionProfiles(
      params.executionMode === "gateway"
        ? (gatewayCaps?.allowedProfiles ?? [])
        : executionProfileSchema.options,
      params.hostBounds,
    ),
    executionMode: params.executionMode,
    availableExecutionModes,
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
        maxProviders: params.hostBounds.maxProviders,
        maxConcurrency: params.hostBounds.maxConcurrency,
        maxResults: params.hostBounds.maxResults,
        maxCandidates: params.hostBounds.maxCandidates,
        maxProviderPageSize: effectiveMaxPageSize,
        maxRequestBudget: params.hostBounds.maxRequestBudget,
        maxTotalRequestBudget: params.hostBounds.maxTotalRequestBudget,
        maxRetries: params.hostBounds.maxRetries,
        maxTimeoutMs: effectiveMaxTimeoutMs,
        maxProviderTimeoutMs: params.hostBounds.maxProviderTimeoutMs,
        ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
          ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
          : {}),
        maxDeadlineMs: params.hostBounds.maxDeadlineMs,
        maxRequestBytes: params.hostBounds.maxRequestBytes,
        maxResponseBytes: params.hostBounds.maxResponseBytes,
      },
    },
    tools: [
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
    ],
    optionalFeatures: {
      queryExpansion: effectiveQueryExpansion,
      scopeAwareDiscovery: true,
      webDiscoveryScopes: [...webSearchScopeSchema.options],
      fixtureMode: availableExecutionModes.includes("fixture"),
      publicationVerification: params.hostBounds.allowPublicationVerification,
    },
    authentication,
  };
}
