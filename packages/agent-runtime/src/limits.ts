import {
  EXECUTION_LIMITS,
  HOSTED_EXECUTION_BOUNDS,
  type ExecutionPolicyBounds,
} from "@workspace/core";
import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";

export {
  providerTimeoutCeilingFor,
  validateHostedProviderOptionCeilings,
  validatePolicyAgainstBounds,
} from "./limits-validation.js";

export interface AgentHostBounds extends Required<
  Omit<ExecutionPolicyBounds, "providerMaxTimeouts">
> {
  readonly providerMaxTimeouts: Readonly<Record<string, number>>;
  readonly maxProviders: number;
  readonly maxRequestBytes: number;
  readonly maxResponseBytes: number;
  readonly maxTextSummaryChars: number;
  readonly allowLlmExpansion: boolean;
  readonly allowPublicationVerification: boolean;
  readonly maxVerificationRequests: number;
}

export const DEFAULT_AGENT_HOST_BOUNDS: Readonly<AgentHostBounds> = {
  ...HOSTED_EXECUTION_BOUNDS,
  maxProviderTimeoutMs:
    HOSTED_EXECUTION_BOUNDS.maxProviderTimeoutMs ??
    GATEWAY_LIMITS.maxProviderTimeoutMs,
  providerMaxTimeouts: { ...HOSTED_EXECUTION_BOUNDS.providerMaxTimeouts },
  maxProviders: 8,
  maxRequestBytes: GATEWAY_LIMITS.maxRequestBodyBytes,
  maxResponseBytes: GATEWAY_LIMITS.maxResponseBodyBytes,
  maxTextSummaryChars: 12_288,
  allowLlmExpansion: true,
  allowPublicationVerification: true,
  maxVerificationRequests: 5,
};

function clampBound(
  value: number | undefined,
  fallback: number,
  max: number,
  min = 0,
): number {
  const safe =
    value === undefined || !Number.isSafeInteger(value) || value < 0
      ? fallback
      : Math.min(value, max);
  return Math.max(min, safe);
}

function resolveProviderTimeoutCaps(
  raw: Readonly<Record<string, number>> | undefined,
  maxProviderTimeoutMs: number,
): Record<string, number> {
  const source = raw ?? DEFAULT_AGENT_HOST_BOUNDS.providerMaxTimeouts;
  const result: Record<string, number> = {};
  for (const [id, value] of Object.entries(source)) {
    if (Number.isSafeInteger(value) && value >= 100) {
      result[id] = Math.min(value, maxProviderTimeoutMs);
    }
  }
  return result;
}

function resolveNumericHostBounds(
  o: Partial<AgentHostBounds>,
  d: Readonly<AgentHostBounds>,
  maxTimeoutMs: number,
  maxProviderTimeoutMs: number,
) {
  const c = clampBound;
  const L = EXECUTION_LIMITS;
  return {
    maxConcurrency: c(o.maxConcurrency, d.maxConcurrency, L.maxConcurrency, 1),
    maxResults: c(o.maxResults, d.maxResults, L.maxResults, 1),
    maxCandidates: c(o.maxCandidates, d.maxCandidates, L.maxCandidates, 1),
    maxProviderPageSize: c(
      o.maxProviderPageSize,
      d.maxProviderPageSize,
      L.maxPageSize,
      1,
    ),
    maxRequestBudget: c(
      o.maxRequestBudget,
      d.maxRequestBudget,
      L.maxRequestBudget,
      1,
    ),
    maxTotalRequestBudget: c(
      o.maxTotalRequestBudget,
      d.maxTotalRequestBudget,
      L.maxTotalRequestBudget,
      1,
    ),
    maxRetries: c(o.maxRetries, d.maxRetries, L.maxRetries),
    maxTimeoutMs,
    maxProviderTimeoutMs,
    maxDeadlineMs: c(o.maxDeadlineMs, d.maxDeadlineMs, L.maxDeadlineMs, 100),
    maxProviders: c(o.maxProviders, d.maxProviders, L.maxProviders, 1),
    maxRequestBytes: c(o.maxRequestBytes, d.maxRequestBytes, 1024 * 1024, 1024),
    maxResponseBytes: c(
      o.maxResponseBytes,
      d.maxResponseBytes,
      16 * 1024 * 1024,
      4096,
    ),
    maxTextSummaryChars: c(
      o.maxTextSummaryChars,
      d.maxTextSummaryChars,
      65_536,
      512,
    ),
    maxVerificationRequests: c(
      o.maxVerificationRequests,
      d.maxVerificationRequests,
      10,
      1,
    ),
  };
}

export function resolveHostBounds(
  overrides?: Partial<AgentHostBounds>,
): AgentHostBounds {
  const d = DEFAULT_AGENT_HOST_BOUNDS;
  if (!overrides) {
    return { ...d, providerMaxTimeouts: { ...d.providerMaxTimeouts } };
  }
  const maxTimeoutMs = clampBound(
    overrides.maxTimeoutMs,
    d.maxTimeoutMs,
    EXECUTION_LIMITS.maxTimeoutMs,
    100,
  );
  const maxProviderTimeoutMs = Math.max(
    maxTimeoutMs,
    clampBound(
      overrides.maxProviderTimeoutMs,
      d.maxProviderTimeoutMs,
      EXECUTION_LIMITS.maxTimeoutMs,
    ),
  );
  return {
    ...resolveNumericHostBounds(
      overrides,
      d,
      maxTimeoutMs,
      maxProviderTimeoutMs,
    ),
    providerMaxTimeouts: resolveProviderTimeoutCaps(
      overrides.providerMaxTimeouts,
      maxProviderTimeoutMs,
    ),
    allowLlmExpansion: overrides.allowLlmExpansion ?? d.allowLlmExpansion,
    allowPublicationVerification:
      overrides.allowPublicationVerification ?? d.allowPublicationVerification,
  };
}
