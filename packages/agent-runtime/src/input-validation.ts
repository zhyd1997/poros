import { redactSecretText } from "@workspace/gateway-contracts";
import { findBuiltInProvider } from "@workspace/providers";
import { findBlockedProvider, type LlmRuntimeConfig } from "./assembly.js";
import type { AgentHostBounds } from "./limits.js";
import {
  agentSearchInputSchema,
  findForbiddenOptionKey,
  findForbiddenTopLevelKeys,
  type AgentSearchInput,
  type ExecutionMode,
  type ValidationIssue,
} from "./schemas.js";

const MAX_VALIDATION_INPUT_BYTES = 128 * 1024;

export interface ParsedSearchEnvelope {
  readonly checkGateway: boolean;
  readonly rawHasProfile: boolean;
  readonly parsed?: AgentSearchInput;
  readonly payloadTooLarge?: boolean;
  readonly issues: ValidationIssue[];
}

export function parseSearchInputEnvelope(
  rawInput: unknown,
  secrets: readonly string[],
): ParsedSearchEnvelope {
  const issues: ValidationIssue[] = [];
  try {
    const byteLength = new TextEncoder().encode(
      JSON.stringify(rawInput ?? {}),
    ).byteLength;
    if (byteLength > MAX_VALIDATION_INPUT_BYTES) {
      return {
        checkGateway: false,
        rawHasProfile: false,
        payloadTooLarge: true,
        issues: [
          {
            severity: "error",
            scope: "local",
            code: "payload-too-large",
            message: `Validation payload exceeds maximum size (${MAX_VALIDATION_INPUT_BYTES} bytes).`,
          },
        ],
      };
    }
  } catch {
    issues.push({
      severity: "error",
      scope: "local",
      code: "invalid-schema",
      message: "Request input must be JSON-serializable.",
    });
  }

  const rawRecord =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const checkGateway = rawRecord.checkGateway !== false;
  const rawHasProfile = Boolean(rawRecord.profile);
  const candidate: Record<string, unknown> = { ...rawRecord };
  delete candidate.checkGateway;

  for (const key of findForbiddenTopLevelKeys(candidate)) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "forbidden-input-field",
      path: key,
      message: `Field '${key}' is forbidden in search requests; supply credentials only through the runtime or transport auth boundary.`,
    });
  }
  collectForbiddenNestedOptionIssues(candidate.providerOptions, issues);

  const parsed = agentSearchInputSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = issue.path.map(String).join(".");
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-schema",
        ...(path ? { path } : {}),
        message: redactSecretText(issue.message, secrets),
      });
    }
    return { checkGateway, rawHasProfile, issues };
  }

  return { checkGateway, rawHasProfile, parsed: parsed.data, issues };
}

function collectForbiddenNestedOptionIssues(
  providerOptions: unknown,
  issues: ValidationIssue[],
): void {
  if (
    !providerOptions ||
    typeof providerOptions !== "object" ||
    Array.isArray(providerOptions)
  ) {
    return;
  }
  for (const [providerId, opts] of Object.entries(
    providerOptions as Record<string, unknown>,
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

export function validateProviderKeyMaps(
  input: AgentSearchInput,
  selectedProviders: readonly string[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  checkProviderMapKeys({
    keys: Object.keys(input.execution?.providerBudgets ?? {}),
    selected: selectedProviders,
    fieldPath: "execution.providerBudgets",
    warningCode: "budget-conflict",
    warningSuffix: "which is not in the selected providers list.",
    issues,
  });
  checkProviderMapKeys({
    keys: Object.keys(input.execution?.providerTimeouts ?? {}),
    selected: selectedProviders,
    fieldPath: "execution.providerTimeouts",
    warningCode: "budget-conflict",
    warningSuffix: "which is not in the selected providers list.",
    issues,
  });
  checkProviderMapKeys({
    keys: Object.keys(input.providerOptions ?? {}),
    selected: selectedProviders,
    fieldPath: "providerOptions",
    warningCode: "unused-provider-options",
    warningSuffix: "which is not in the selected providers list.",
    issues,
  });
  return issues;
}

function checkProviderMapKeys(params: {
  readonly keys: readonly string[];
  readonly selected: readonly string[];
  readonly fieldPath: string;
  readonly warningCode: "budget-conflict" | "unused-provider-options";
  readonly warningSuffix: string;
  readonly issues: ValidationIssue[];
}): void {
  for (const providerId of params.keys) {
    if (!findBuiltInProvider(providerId)) {
      params.issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-provider",
        path: `${params.fieldPath}.${providerId}`,
        provider: providerId,
        message: `Unknown provider '${providerId}' in ${params.fieldPath}.`,
      });
    } else if (!params.selected.includes(providerId)) {
      params.issues.push({
        severity: "warning",
        scope: "local",
        code: params.warningCode,
        path: `${params.fieldPath}.${providerId}`,
        provider: providerId,
        message:
          params.warningCode === "unused-provider-options"
            ? `providerOptions contains settings for '${providerId}', ${params.warningSuffix}`
            : `${params.fieldPath} specifies '${providerId}', ${params.warningSuffix}`,
      });
    }
  }
}

export function validateResponseAndVerification(
  input: AgentSearchInput,
  hostBounds: AgentHostBounds,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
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
  if (!input.verification?.enabled) return issues;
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
  return issues;
}

export function validateSelectedProviderIds(
  selectedProviders: readonly string[],
  executionMode: ExecutionMode,
  maxProviders: number,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (selectedProviders.length > maxProviders) {
    issues.push({
      severity: "error",
      scope: "local",
      code: "limit-exceeded",
      path: "providers",
      message: `Selected provider count (${selectedProviders.length}) exceeds host limit (${maxProviders}).`,
    });
  }
  for (const id of selectedProviders) {
    const blocked = findBlockedProvider(id);
    if (blocked) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "blocked-provider",
        path: "providers",
        provider: id,
        message: blocked.reason,
      });
    } else if (!findBuiltInProvider(id)) {
      issues.push({
        severity: "error",
        scope: "local",
        code: "invalid-provider",
        path: "providers",
        provider: id,
        message: `Unknown provider '${id}'.`,
      });
    } else if (executionMode === "fixture" && id !== "mock") {
      issues.push({
        severity: "error",
        scope: "local",
        code: "provider-unavailable",
        path: "providers",
        provider: id,
        message: `Provider '${id}' is disabled in offline fixture mode (use 'mock').`,
      });
    }
  }
  return issues;
}

export function validateLocalLlmAndBuildConfig(params: {
  readonly input: AgentSearchInput;
  readonly executionMode: ExecutionMode;
  readonly allowLlmExpansion: boolean;
  readonly directLlmOptions?: Record<string, unknown>;
  readonly fixtureLlmQueries?: Readonly<Record<string, string[]>>;
}): {
  readonly issues: ValidationIssue[];
  readonly llmConfig?: LlmRuntimeConfig;
} {
  const { input, executionMode } = params;
  if (!input.llm) return { issues: [] };
  if (!params.allowLlmExpansion) {
    return {
      issues: [
        {
          severity: "error",
          scope: "local",
          code: "unsupported-feature",
          path: "llm",
          message: "Query expansion (llm) is disabled by host policy.",
        },
      ],
    };
  }
  if (
    executionMode === "gateway" &&
    input.llm.provider !== "openai-compatible"
  ) {
    return {
      issues: [
        {
          severity: "error",
          scope: "local",
          code: "unsupported-option",
          path: "llm.provider",
          message:
            "Gateway mode only supports llm.provider = 'openai-compatible' when authorized.",
        },
      ],
    };
  }
  if (executionMode === "fixture" && input.llm.provider !== "mock") {
    return {
      issues: [
        {
          severity: "error",
          scope: "local",
          code: "unsupported-option",
          path: "llm.provider",
          message: "Offline fixture mode only supports llm.provider = 'mock'.",
        },
      ],
    };
  }
  if (input.llm.provider === "mock") {
    const fallback =
      executionMode === "fixture" ? [`${input.query} Remote`] : [];
    return {
      issues: [],
      llmConfig: {
        provider: "mock",
        model: input.llm.model,
        queries: params.fixtureLlmQueries?.[input.llm.model] ?? fallback,
      },
    };
  }
  return {
    issues: [],
    llmConfig: {
      provider: "openai-compatible",
      model: input.llm.model,
      ...(executionMode === "direct" && params.directLlmOptions
        ? { options: params.directLlmOptions }
        : {}),
    },
  };
}
