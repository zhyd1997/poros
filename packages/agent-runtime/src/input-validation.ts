import { findBuiltInProvider } from "@workspace/providers";
import { AgentRuntimeError } from "./config.js";
import type { AgentHostBounds } from "./limits.js";
import {
  agentSearchInputSchema,
  findForbiddenOptionKey,
  findForbiddenTopLevelKeys,
  type AgentSearchInput,
  type ValidationIssue,
} from "./schemas.js";
import { redactSecretText } from "@workspace/gateway-contracts";

export const MAX_VALIDATION_INPUT_BYTES = 128 * 1024;

export function measureValidationPayloadBytes(
  rawInput: unknown,
): number | null {
  try {
    return new TextEncoder().encode(JSON.stringify(rawInput ?? {})).byteLength;
  } catch {
    return null;
  }
}

export function collectForbiddenInputIssues(
  candidate: Record<string, unknown>,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const key of findForbiddenTopLevelKeys(candidate)) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "forbidden-input-field",
      path: key,
      message: `Field '${key}' is forbidden in search requests; supply credentials only through the runtime or transport auth boundary.`,
    });
  }
  if (
    candidate.providerOptions &&
    typeof candidate.providerOptions === "object" &&
    !Array.isArray(candidate.providerOptions)
  ) {
    for (const [providerId, opts] of Object.entries(
      candidate.providerOptions as Record<string, unknown>,
    )) {
      const forbidden = findForbiddenOptionKey(opts, [
        "providerOptions",
        providerId,
      ]);
      if (forbidden) {
        issues.push({
          severity: "error",
          scope: "local",
          code: "forbidden-option-key",
          path: forbidden.path,
          provider: providerId,
          message: `Provider options for '${providerId}' contain a forbidden key or exceed nesting/size bounds.`,
        });
      }
    }
  }
  return issues;
}

export function parseSearchCandidate(
  candidate: Record<string, unknown>,
  secrets: readonly string[],
):
  | { ok: true; input: AgentSearchInput }
  | { ok: false; issues: ValidationIssue[] } {
  const parsed = agentSearchInputSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, input: parsed.data };
  return {
    ok: false,
    issues: parsed.error.issues.map((issue) => {
      const path = issue.path.map(String).join(".");
      return {
        severity: "error" as const,
        scope: "local" as const,
        code: "invalid-schema",
        ...(path ? { path } : {}),
        message: redactSecretText(issue.message, secrets),
      };
    }),
  };
}

export function collectSelectionIssues(params: {
  readonly input: AgentSearchInput;
  readonly uniqueProviders: readonly string[];
  readonly hostBounds: AgentHostBounds;
  readonly executionMode: "direct" | "gateway" | "fixture";
}): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const { input, uniqueProviders, hostBounds, executionMode } = params;

  for (const budgetProvider of Object.keys(
    input.execution?.providerBudgets ?? {},
  )) {
    if (!findBuiltInProvider(budgetProvider)) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-provider",
        path: `execution.providerBudgets.${budgetProvider}`,
        provider: budgetProvider,
        message: `Unknown provider '${budgetProvider}' in execution.providerBudgets.`,
      });
    } else if (!uniqueProviders.includes(budgetProvider)) {
      issues.push({
        severity: "warning",
        scope: "local",
        code: "budget-conflict",
        path: `execution.providerBudgets.${budgetProvider}`,
        provider: budgetProvider,
        message: `execution.providerBudgets specifies '${budgetProvider}', which is not in the selected providers list.`,
      });
    }
  }

  for (const timeoutProvider of Object.keys(
    input.execution?.providerTimeouts ?? {},
  )) {
    if (!findBuiltInProvider(timeoutProvider)) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-provider",
        path: `execution.providerTimeouts.${timeoutProvider}`,
        provider: timeoutProvider,
        message: `Unknown provider '${timeoutProvider}' in execution.providerTimeouts.`,
      });
    } else if (!uniqueProviders.includes(timeoutProvider)) {
      issues.push({
        severity: "warning",
        scope: "local",
        code: "budget-conflict",
        path: `execution.providerTimeouts.${timeoutProvider}`,
        provider: timeoutProvider,
        message: `execution.providerTimeouts specifies '${timeoutProvider}', which is not in the selected providers list.`,
      });
    }
  }

  if (
    input.response?.maxResponseBytes !== undefined &&
    input.response.maxResponseBytes > hostBounds.maxResponseBytes
  ) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: "response.maxResponseBytes",
      message: `response.maxResponseBytes (${input.response.maxResponseBytes}) exceeds host limit (${hostBounds.maxResponseBytes}).`,
    });
  }

  if (input.verification?.enabled) {
    if (!hostBounds.allowPublicationVerification) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "unsupported-feature",
        path: "verification",
        message:
          "Public-page publication verification is disabled by host policy.",
      });
    } else if (
      input.verification.maxRequests !== undefined &&
      input.verification.maxRequests > hostBounds.maxVerificationRequests
    ) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "limit-exceeded",
        path: "verification.maxRequests",
        message: `verification.maxRequests (${input.verification.maxRequests}) exceeds host limit (${hostBounds.maxVerificationRequests}).`,
      });
    }
  }

  for (const optionProvider of Object.keys(input.providerOptions ?? {})) {
    if (!findBuiltInProvider(optionProvider)) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-provider",
        path: `providerOptions.${optionProvider}`,
        provider: optionProvider,
        message: `Unknown provider '${optionProvider}' in providerOptions.`,
      });
    } else if (!uniqueProviders.includes(optionProvider)) {
      issues.push({
        severity: "warning",
        scope: "local",
        code: "unused-provider-options",
        path: `providerOptions.${optionProvider}`,
        provider: optionProvider,
        message: `providerOptions contains settings for '${optionProvider}', which is not in the selected providers list.`,
      });
    }
  }

  if (input.llm) {
    if (!hostBounds.allowLlmExpansion) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "unsupported-feature",
        path: "llm",
        message: "Query expansion (llm) is disabled by host policy.",
      });
    } else if (
      executionMode === "gateway" &&
      input.llm.provider !== "openai-compatible"
    ) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "unsupported-option",
        path: "llm.provider",
        message:
          "Gateway mode only supports llm.provider = 'openai-compatible' when authorized.",
      });
    } else if (executionMode === "fixture" && input.llm.provider !== "mock") {
      issues.push({
        severity: "error",
        scope: "local",
        code: "unsupported-option",
        path: "llm.provider",
        message: "Offline fixture mode only supports llm.provider = 'mock'.",
      });
    }
  }

  return issues;
}

export function throwOnFatalSearchInput(rawInput: unknown, secrets: string[]) {
  const forbiddenTopLevel = findForbiddenTopLevelKeys(rawInput);
  if (forbiddenTopLevel.length > 0) {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: `Forbidden input field(s): ${forbiddenTopLevel.join(", ")}. Credentials and Gateway endpoints must never be passed in tool payloads.`,
    });
  }
  const parsed = agentSearchInputSchema.safeParse(rawInput);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = first?.path.length ? `${first.path.join(".")}: ` : "";
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: redactSecretText(
        `Invalid search request (${path}${first?.message ?? "schema validation failed"}).`,
        secrets,
      ),
    });
  }
  return parsed.data;
}
