import {
  enforceExecutionPolicyBounds,
  executionPolicySchema,
  type ExecutionPolicy,
} from "@workspace/core";
import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";
import type { AgentHostBounds } from "./limits.js";
import type { ValidationIssue } from "./schemas.js";

const MAX_PROVIDER_SOURCES_OPTION = 20;
const MAX_THEIRSTACK_COUNTRY_CODES = 50;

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

function pushLimitError(
  issues: ValidationIssue[],
  path: string,
  message: string,
  provider?: string,
): void {
  issues.push({
    severity: "error",
    scope: "local",
    code: "limit-exceeded",
    path,
    ...(provider ? { provider } : {}),
    message,
  });
}

function collectPolicyUpperBoundIssues(
  input: Partial<ExecutionPolicy>,
  bounds: AgentHostBounds,
  issues: ValidationIssue[],
): void {
  const checks: readonly [string, number | undefined, number][] = [
    ["concurrency", input.concurrency, bounds.maxConcurrency],
    ["maxResults", input.maxResults, bounds.maxResults],
    ["maxCandidates", input.maxCandidates, bounds.maxCandidates],
    [
      "maxCandidatesPerProvider",
      input.maxCandidatesPerProvider,
      bounds.maxCandidates,
    ],
    ["providerPageSize", input.providerPageSize, bounds.maxProviderPageSize],
    ["requestBudget", input.requestBudget, bounds.maxRequestBudget],
    [
      "totalRequestBudget",
      input.totalRequestBudget,
      bounds.maxTotalRequestBudget,
    ],
    ["retries", input.retries, bounds.maxRetries],
    ["timeoutMs", input.timeoutMs, bounds.maxTimeoutMs],
    ["deadlineMs", input.deadlineMs, bounds.maxDeadlineMs],
  ];
  for (const [field, value, limit] of checks) {
    if (value !== undefined && value > limit) {
      pushLimitError(
        issues,
        `execution.${field}`,
        `execution.${field} (${value}) exceeds host limit (${limit}).`,
      );
    }
  }
}

function collectProviderPolicyIssues(
  input: Partial<ExecutionPolicy>,
  bounds: AgentHostBounds,
  issues: ValidationIssue[],
): void {
  for (const [providerId, budget] of Object.entries(
    input.providerBudgets ?? {},
  )) {
    if (budget > bounds.maxRequestBudget) {
      pushLimitError(
        issues,
        `execution.providerBudgets.${providerId}`,
        `Provider budget for '${providerId}' (${budget}) exceeds host limit (${bounds.maxRequestBudget}).`,
        providerId,
      );
    }
  }
  for (const [providerId, timeoutMs] of Object.entries(
    input.providerTimeouts ?? {},
  )) {
    const ceiling = providerTimeoutCeilingFor(bounds, providerId);
    if (timeoutMs > ceiling) {
      pushLimitError(
        issues,
        `execution.providerTimeouts.${providerId}`,
        `Provider timeout for '${providerId}' (${timeoutMs} ms) exceeds host limit (${ceiling} ms).`,
        providerId,
      );
    }
  }
}

export function collectBudgetConflictWarnings(
  boundedPolicy: ExecutionPolicy,
  issues: ValidationIssue[],
): void {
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
  for (const [providerId, timeoutMs] of Object.entries(
    boundedPolicy.providerTimeouts ?? {},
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

export function validatePolicyAgainstBounds(
  rawPolicy: Partial<ExecutionPolicy> | undefined,
  bounds: AgentHostBounds,
  options?: { readonly skipConflictWarnings?: boolean },
): { issues: ValidationIssue[]; boundedPolicy: ExecutionPolicy } {
  const issues: ValidationIssue[] = [];
  const input = rawPolicy ?? {};
  collectPolicyUpperBoundIssues(input, bounds, issues);
  collectProviderPolicyIssues(input, bounds, issues);
  const parsed = executionPolicySchema.parse(input);
  const boundedPolicy = enforceExecutionPolicyBounds(parsed, bounds);
  if (!options?.skipConflictWarnings) {
    collectBudgetConflictWarnings(boundedPolicy, issues);
  }
  return { issues, boundedPolicy };
}

function checkArrayLengthCeiling(
  options: Record<string, unknown>,
  field: string,
  max: number,
  message: string,
): ValidationIssue | null {
  const value = options[field];
  if (Array.isArray(value) && value.length > max) {
    return {
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${field}`,
      message,
    };
  }
  return null;
}

function checkNumericCeiling(
  providerId: string,
  options: Record<string, unknown>,
  field: string,
  max: number,
  message: string,
): ValidationIssue | null {
  const value = options[field];
  if (typeof value === "number" && value > max) {
    return {
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: `providerOptions.${providerId}.${field}`,
      provider: providerId,
      message,
    };
  }
  return null;
}

export function validateHostedProviderOptionCeilings(
  providerId: string,
  options: Record<string, unknown> | undefined,
  maxPageSize: number,
): ValidationIssue[] {
  if (!options) return [];
  const candidates: (ValidationIssue | null)[] = [];

  if (providerId === "greenhouse") {
    const issue = checkArrayLengthCeiling(
      options,
      "boards",
      GATEWAY_LIMITS.maxGreenhouseBoards,
      `Greenhouse boards option exceeds maximum limit (${GATEWAY_LIMITS.maxGreenhouseBoards}).`,
    );
    if (issue) {
      candidates.push({
        ...issue,
        path: `providerOptions.${providerId}.boards`,
        provider: providerId,
      });
    }
  } else if (providerId === "jobo" || providerId === "jobspipe") {
    const issue = checkArrayLengthCeiling(
      options,
      "sources",
      MAX_PROVIDER_SOURCES_OPTION,
      `Provider sources option exceeds maximum limit (${MAX_PROVIDER_SOURCES_OPTION}).`,
    );
    if (issue) {
      candidates.push({
        ...issue,
        path: `providerOptions.${providerId}.sources`,
        provider: providerId,
      });
    }
  } else if (providerId === "theirstack") {
    const issue = checkArrayLengthCeiling(
      options,
      "countryCodes",
      MAX_THEIRSTACK_COUNTRY_CODES,
      `TheirStack countryCodes option exceeds maximum limit (${MAX_THEIRSTACK_COUNTRY_CODES}).`,
    );
    if (issue) {
      candidates.push({
        ...issue,
        path: `providerOptions.${providerId}.countryCodes`,
        provider: providerId,
      });
    }
  } else if (providerId === "mock") {
    candidates.push(
      checkNumericCeiling(
        providerId,
        options,
        "pageSize",
        maxPageSize,
        `Mock pageSize (${options.pageSize}) exceeds host page size limit (${maxPageSize}).`,
      ),
    );
  } else if (providerId === "exa" || providerId === "firecrawl") {
    candidates.push(
      checkNumericCeiling(
        providerId,
        options,
        "maxResultsPerQuery",
        maxPageSize,
        `${providerId} maxResultsPerQuery (${options.maxResultsPerQuery}) exceeds host page size limit (${maxPageSize}).`,
      ),
    );
  }

  return candidates.filter((i): i is ValidationIssue => i !== null);
}
