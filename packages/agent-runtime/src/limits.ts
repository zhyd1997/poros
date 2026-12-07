import {
  EXECUTION_LIMITS,
  HOSTED_EXECUTION_BOUNDS,
  enforceExecutionPolicyBounds,
  executionPolicySchema,
  type ExecutionPolicy,
  type ExecutionPolicyBounds,
} from "@workspace/core";
import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";
import type { ValidationIssue } from "./schemas.js";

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

const MAX_PROVIDER_SOURCES_OPTION = 20;
const MAX_THEIRSTACK_COUNTRY_CODES = 50;

export function resolveHostBounds(
  overrides?: Partial<AgentHostBounds>,
): AgentHostBounds {
  if (!overrides) {
    return {
      ...DEFAULT_AGENT_HOST_BOUNDS,
      providerMaxTimeouts: { ...DEFAULT_AGENT_HOST_BOUNDS.providerMaxTimeouts },
    };
  }
  const clamp = (value: number | undefined, fallback: number, max: number) => {
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
      return fallback;
    }
    return Math.min(value, max);
  };
  const maxTimeoutMs = Math.max(
    100,
    clamp(
      overrides.maxTimeoutMs,
      DEFAULT_AGENT_HOST_BOUNDS.maxTimeoutMs,
      EXECUTION_LIMITS.maxTimeoutMs,
    ),
  );
  const maxProviderTimeoutMs = Math.max(
    maxTimeoutMs,
    clamp(
      overrides.maxProviderTimeoutMs,
      DEFAULT_AGENT_HOST_BOUNDS.maxProviderTimeoutMs,
      EXECUTION_LIMITS.maxTimeoutMs,
    ),
  );
  const rawProviderMaxTimeouts =
    overrides.providerMaxTimeouts ??
    DEFAULT_AGENT_HOST_BOUNDS.providerMaxTimeouts;
  const providerMaxTimeouts: Record<string, number> = {};
  for (const [id, value] of Object.entries(rawProviderMaxTimeouts)) {
    if (Number.isSafeInteger(value) && value >= 100) {
      providerMaxTimeouts[id] = Math.min(value, maxProviderTimeoutMs);
    }
  }
  return {
    maxConcurrency: Math.max(
      1,
      clamp(
        overrides.maxConcurrency,
        DEFAULT_AGENT_HOST_BOUNDS.maxConcurrency,
        EXECUTION_LIMITS.maxConcurrency,
      ),
    ),
    maxResults: Math.max(
      1,
      clamp(
        overrides.maxResults,
        DEFAULT_AGENT_HOST_BOUNDS.maxResults,
        EXECUTION_LIMITS.maxResults,
      ),
    ),
    maxCandidates: Math.max(
      1,
      clamp(
        overrides.maxCandidates,
        DEFAULT_AGENT_HOST_BOUNDS.maxCandidates,
        EXECUTION_LIMITS.maxCandidates,
      ),
    ),
    maxProviderPageSize: Math.max(
      1,
      clamp(
        overrides.maxProviderPageSize,
        DEFAULT_AGENT_HOST_BOUNDS.maxProviderPageSize,
        EXECUTION_LIMITS.maxPageSize,
      ),
    ),
    maxRequestBudget: Math.max(
      1,
      clamp(
        overrides.maxRequestBudget,
        DEFAULT_AGENT_HOST_BOUNDS.maxRequestBudget,
        EXECUTION_LIMITS.maxRequestBudget,
      ),
    ),
    maxTotalRequestBudget: Math.max(
      1,
      clamp(
        overrides.maxTotalRequestBudget,
        DEFAULT_AGENT_HOST_BOUNDS.maxTotalRequestBudget,
        EXECUTION_LIMITS.maxTotalRequestBudget,
      ),
    ),
    maxRetries: clamp(
      overrides.maxRetries,
      DEFAULT_AGENT_HOST_BOUNDS.maxRetries,
      EXECUTION_LIMITS.maxRetries,
    ),
    maxTimeoutMs,
    maxProviderTimeoutMs,
    providerMaxTimeouts,
    maxDeadlineMs: Math.max(
      100,
      clamp(
        overrides.maxDeadlineMs,
        DEFAULT_AGENT_HOST_BOUNDS.maxDeadlineMs,
        EXECUTION_LIMITS.maxDeadlineMs,
      ),
    ),
    maxProviders: Math.max(
      1,
      clamp(
        overrides.maxProviders,
        DEFAULT_AGENT_HOST_BOUNDS.maxProviders,
        EXECUTION_LIMITS.maxProviders,
      ),
    ),
    maxRequestBytes: Math.max(
      1024,
      clamp(
        overrides.maxRequestBytes,
        DEFAULT_AGENT_HOST_BOUNDS.maxRequestBytes,
        1024 * 1024,
      ),
    ),
    maxResponseBytes: Math.max(
      4096,
      clamp(
        overrides.maxResponseBytes,
        DEFAULT_AGENT_HOST_BOUNDS.maxResponseBytes,
        16 * 1024 * 1024,
      ),
    ),
    maxTextSummaryChars: Math.max(
      512,
      clamp(
        overrides.maxTextSummaryChars,
        DEFAULT_AGENT_HOST_BOUNDS.maxTextSummaryChars,
        65_536,
      ),
    ),
    allowLlmExpansion:
      overrides.allowLlmExpansion ??
      DEFAULT_AGENT_HOST_BOUNDS.allowLlmExpansion,
    allowPublicationVerification:
      overrides.allowPublicationVerification ??
      DEFAULT_AGENT_HOST_BOUNDS.allowPublicationVerification,
    maxVerificationRequests: Math.max(
      1,
      clamp(
        overrides.maxVerificationRequests,
        DEFAULT_AGENT_HOST_BOUNDS.maxVerificationRequests,
        10,
      ),
    ),
  };
}

export function providerTimeoutCeilingFor(
  bounds: Pick<
    AgentHostBounds,
    "maxTimeoutMs" | "maxProviderTimeoutMs" | "providerMaxTimeouts"
  >,
  providerId: string,
): number {
  const override = bounds.providerMaxTimeouts[providerId];
  if (override !== undefined && Number.isFinite(override)) {
    return Math.min(bounds.maxProviderTimeoutMs, override);
  }
  return bounds.maxTimeoutMs;
}

export function validatePolicyAgainstBounds(
  rawPolicy: Partial<ExecutionPolicy> | undefined,
  bounds: AgentHostBounds,
): { issues: ValidationIssue[]; boundedPolicy: ExecutionPolicy } {
  const issues: ValidationIssue[] = [];
  const input = rawPolicy ?? {};

  const checkUpper = (
    field: string,
    value: number | undefined,
    limit: number,
  ) => {
    if (value !== undefined && value > limit) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "limit-exceeded",
        path: `execution.${field}`,
        message: `execution.${field} (${value}) exceeds host limit (${limit}).`,
      });
    }
  };

  checkUpper("concurrency", input.concurrency, bounds.maxConcurrency);
  checkUpper("maxResults", input.maxResults, bounds.maxResults);
  checkUpper("maxCandidates", input.maxCandidates, bounds.maxCandidates);
  checkUpper(
    "maxCandidatesPerProvider",
    input.maxCandidatesPerProvider,
    bounds.maxCandidates,
  );
  checkUpper(
    "providerPageSize",
    input.providerPageSize,
    bounds.maxProviderPageSize,
  );
  checkUpper("requestBudget", input.requestBudget, bounds.maxRequestBudget);
  checkUpper(
    "totalRequestBudget",
    input.totalRequestBudget,
    bounds.maxTotalRequestBudget,
  );
  checkUpper("retries", input.retries, bounds.maxRetries);
  checkUpper("timeoutMs", input.timeoutMs, bounds.maxTimeoutMs);
  checkUpper("deadlineMs", input.deadlineMs, bounds.maxDeadlineMs);

  if (input.providerBudgets) {
    for (const [providerId, budget] of Object.entries(input.providerBudgets)) {
      if (budget > bounds.maxRequestBudget) {
        issues.push({
          severity: "error",
          scope: "local",
          code: "limit-exceeded",
          path: `execution.providerBudgets.${providerId}`,
          provider: providerId,
          message: `Provider budget for '${providerId}' (${budget}) exceeds host limit (${bounds.maxRequestBudget}).`,
        });
      }
    }
  }

  if (input.providerTimeouts) {
    for (const [providerId, timeoutMs] of Object.entries(
      input.providerTimeouts,
    )) {
      const ceiling = providerTimeoutCeilingFor(bounds, providerId);
      if (timeoutMs > ceiling) {
        issues.push({
          severity: "error",
          scope: "local",
          code: "limit-exceeded",
          path: `execution.providerTimeouts.${providerId}`,
          provider: providerId,
          message: `Provider timeout for '${providerId}' (${timeoutMs} ms) exceeds host limit (${ceiling} ms).`,
        });
      }
    }
  }

  const parsed = executionPolicySchema.parse(input);
  const boundedPolicy = enforceExecutionPolicyBounds(parsed, bounds);

  if (
    boundedPolicy.maxCandidates !== undefined &&
    boundedPolicy.maxCandidates < boundedPolicy.maxResults
  ) {
    issues.push({
      severity: "warning",
      scope: "local",
      code: "budget-conflict",
      path: "execution.maxCandidates",
      message: `maxCandidates (${boundedPolicy.maxCandidates}) is smaller than maxResults (${boundedPolicy.maxResults}); final output will be capped by maxCandidates.`,
    });
  }

  if (boundedPolicy.timeoutMs > boundedPolicy.deadlineMs) {
    issues.push({
      severity: "warning",
      scope: "local",
      code: "budget-conflict",
      path: "execution.timeoutMs",
      message: `timeoutMs (${boundedPolicy.timeoutMs}) exceeds deadlineMs (${boundedPolicy.deadlineMs}); requests will be cut off by deadlineMs.`,
    });
  }

  if (boundedPolicy.providerTimeouts) {
    for (const [providerId, timeoutMs] of Object.entries(
      boundedPolicy.providerTimeouts,
    )) {
      if (timeoutMs > boundedPolicy.deadlineMs) {
        issues.push({
          severity: "warning",
          scope: "local",
          code: "budget-conflict",
          path: `execution.providerTimeouts.${providerId}`,
          provider: providerId,
          message: `providerTimeouts.${providerId} (${timeoutMs}) exceeds deadlineMs (${boundedPolicy.deadlineMs}); requests will be cut off by deadlineMs.`,
        });
      }
    }
  }

  return { issues, boundedPolicy };
}

export function validateHostedProviderOptionCeilings(
  providerId: string,
  options: Record<string, unknown> | undefined,
  maxPageSize: number,
): ValidationIssue[] {
  if (!options) return [];
  const issues: ValidationIssue[] = [];

  if (
    providerId === "greenhouse" &&
    Array.isArray(options.boards) &&
    options.boards.length > GATEWAY_LIMITS.maxGreenhouseBoards
  ) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${providerId}.boards`,
      provider: providerId,
      message: `Greenhouse boards option exceeds maximum limit (${GATEWAY_LIMITS.maxGreenhouseBoards}).`,
    });
  }

  if (
    (providerId === "jobo" || providerId === "jobspipe") &&
    Array.isArray(options.sources) &&
    options.sources.length > MAX_PROVIDER_SOURCES_OPTION
  ) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${providerId}.sources`,
      provider: providerId,
      message: `Provider sources option exceeds maximum limit (${MAX_PROVIDER_SOURCES_OPTION}).`,
    });
  }

  if (
    providerId === "theirstack" &&
    Array.isArray(options.countryCodes) &&
    options.countryCodes.length > MAX_THEIRSTACK_COUNTRY_CODES
  ) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${providerId}.countryCodes`,
      provider: providerId,
      message: `TheirStack countryCodes option exceeds maximum limit (${MAX_THEIRSTACK_COUNTRY_CODES}).`,
    });
  }

  if (
    providerId === "mock" &&
    typeof options.pageSize === "number" &&
    options.pageSize > maxPageSize
  ) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${providerId}.pageSize`,
      provider: providerId,
      message: `Mock pageSize (${options.pageSize}) exceeds host page size limit (${maxPageSize}).`,
    });
  }

  if (
    (providerId === "exa" || providerId === "firecrawl") &&
    typeof options.maxResultsPerQuery === "number" &&
    options.maxResultsPerQuery > maxPageSize
  ) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${providerId}.maxResultsPerQuery`,
      provider: providerId,
      message: `${providerId} maxResultsPerQuery (${options.maxResultsPerQuery}) exceeds host page size limit (${maxPageSize}).`,
    });
  }

  return issues;
}
