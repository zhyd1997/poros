import { AgentRuntimeError, type AgentRuntimeErrorCode } from "./config.js";
import type { ValidationIssue } from "./schemas.js";

export type WarningValidationIssueCode =
  | "budget-conflict"
  | "scope-budget-shortfall"
  | "expansion-budget-shortfall"
  | "unused-provider-options"
  | "gateway-validation-skipped";

export type ErrorValidationIssueCode =
  | "protocol-incompatible"
  | "limit-exceeded"
  | "llm-unauthorized"
  | "llm-unavailable"
  | "llm-model-not-allowed"
  | "provider-unauthorized"
  | "provider-unavailable"
  | "invalid-provider-options"
  | "invalid-execution-plan"
  | "blocked-provider"
  | "invalid-provider"
  | "unsupported-feature"
  | "unsupported-option"
  | "forbidden-input-field"
  | "forbidden-option-key"
  | "invalid-schema"
  | "payload-too-large"
  | "authentication-failed"
  | "authorization-failed"
  | "gateway-unavailable"
  | "rate-limit-exceeded"
  | "quota-exceeded"
  | "request-timeout"
  | "request-cancelled"
  | "execution-failed"
  | "configuration-error"
  | "invalid-input";

export type KnownValidationIssueCode =
  | WarningValidationIssueCode
  | ErrorValidationIssueCode;

export type SearchIssueDecision =
  | { readonly kind: "warning" }
  | { readonly kind: "provider-partial" }
  | { readonly kind: "fatal"; readonly error: AgentRuntimeError };

interface ErrorSpec {
  readonly code: AgentRuntimeErrorCode;
  readonly status?: number;
  readonly retryable?: boolean;
}

const FATAL_ERROR_MAP = {
  "protocol-incompatible": { code: "PROTOCOL_INCOMPATIBLE", status: 409 },
  "limit-exceeded": { code: "LIMIT_EXCEEDED" },
  "llm-unauthorized": { code: "AUTHORIZATION_FAILED", status: 403 },
  "llm-unavailable": { code: "INVALID_INPUT" },
  "llm-model-not-allowed": { code: "INVALID_INPUT" },
  "provider-unauthorized": { code: "AUTHORIZATION_FAILED", status: 403 },
  "provider-unavailable": { code: "INVALID_INPUT" },
  "invalid-provider-options": { code: "INVALID_INPUT" },
  "invalid-execution-plan": { code: "INVALID_INPUT" },
  "blocked-provider": { code: "INVALID_INPUT" },
  "invalid-provider": { code: "INVALID_INPUT" },
  "unsupported-feature": { code: "INVALID_INPUT" },
  "unsupported-option": { code: "INVALID_INPUT" },
  "forbidden-input-field": { code: "INVALID_INPUT" },
  "forbidden-option-key": { code: "INVALID_INPUT" },
  "invalid-schema": { code: "INVALID_INPUT" },
  "payload-too-large": { code: "INVALID_INPUT" },
  "authentication-failed": { code: "AUTHENTICATION_FAILED", status: 401 },
  "authorization-failed": { code: "AUTHORIZATION_FAILED", status: 403 },
  "gateway-unavailable": {
    code: "GATEWAY_UNAVAILABLE",
    retryable: true,
    status: 503,
  },
  "rate-limit-exceeded": {
    code: "RATE_LIMIT_EXCEEDED",
    retryable: true,
    status: 429,
  },
  "quota-exceeded": { code: "QUOTA_EXCEEDED", status: 429 },
  "request-timeout": { code: "REQUEST_TIMEOUT", status: 504 },
  "request-cancelled": { code: "REQUEST_CANCELLED", status: 408 },
  "execution-failed": { code: "EXECUTION_FAILED" },
  "configuration-error": { code: "CONFIGURATION_ERROR" },
  "invalid-input": { code: "INVALID_INPUT" },
} as const satisfies Record<ErrorValidationIssueCode, ErrorSpec>;

const PARTIAL_ELIGIBLE_GATEWAY_CODES = new Set<string>([
  "provider-unauthorized",
  "provider-unavailable",
]);

function toRuntimeError(spec: ErrorSpec, message: string): AgentRuntimeError {
  return new AgentRuntimeError({
    code: spec.code,
    message,
    ...(spec.status !== undefined ? { status: spec.status } : {}),
    ...(spec.retryable !== undefined ? { retryable: spec.retryable } : {}),
  });
}

/**
 * Exhaustively classify a ValidationIssue for `AgentRuntime.search()`:
 * - Non-error severities remain warnings.
 * - Explicit non-profile Gateway provider auth/availability errors are
 *   dispatched so Gateway returns per-provider partial failure diagnostics.
 * - Every other error (including protocol-incompatible, invalid plans/options,
 *   and any unrecognized error code) fails closed before upstream dispatch.
 */
export function classifyValidationIssueForSearch(
  issue: ValidationIssue,
  rawHasProfile: boolean,
): SearchIssueDecision {
  if (issue.severity !== "error") {
    return { kind: "warning" };
  }
  if (
    issue.scope === "gateway" &&
    !rawHasProfile &&
    PARTIAL_ELIGIBLE_GATEWAY_CODES.has(issue.code)
  ) {
    return { kind: "provider-partial" };
  }
  const spec = Object.hasOwn(FATAL_ERROR_MAP, issue.code)
    ? FATAL_ERROR_MAP[issue.code as ErrorValidationIssueCode]
    : { code: "INVALID_INPUT" as const };
  return { kind: "fatal", error: toRuntimeError(spec, issue.message) };
}
