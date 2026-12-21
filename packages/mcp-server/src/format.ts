import {
  type AgentCapabilitiesResult,
  type ListProvidersResult,
  type ValidateRequestResult,
} from "@workspace/agent-runtime";
import { redactSecretText } from "@workspace/gateway-contracts";
import { boundText, sanitizeLine } from "./format-text.js";

export {
  formatSearchResultText,
  type FormatSearchResultOptions,
} from "./format-search.js";

function formatProviderEntry(p: ListProvidersResult["providers"][number]) {
  const parts = [
    `${p.id} [${p.category}${p.fixture ? ", testing-only fixture" : ""}]`,
    `status=${p.status}`,
    `authorized=${p.authorized}`,
    `available=${p.available}`,
  ];
  if (p.reasonCode) parts.push(`reasonCode=${p.reasonCode}`);
  if (p.maxTimeoutMs !== undefined)
    parts.push(`maxTimeoutMs=${p.maxTimeoutMs}`);
  if (p.operations.length) parts.push(`ops=${p.operations.join(",")}`);
  if (p.allowedModels?.length)
    parts.push(`models=${p.allowedModels.join(",")}`);
  if (p.reason) parts.push(`note=${sanitizeLine(p.reason)}`);
  return `- ${parts.join(" | ")}`;
}

export function formatListProvidersText(
  result: ListProvidersResult,
  maxChars: number,
  secrets: readonly string[],
  maxBytes?: number,
): string {
  const providerTimeouts = result.limits.providerMaxTimeoutMs
    ? `, providerMaxTimeoutMs=${JSON.stringify(result.limits.providerMaxTimeoutMs)}`
    : "";
  const lines: string[] = [
    `Poros providers (mode=${result.executionMode}${result.principalId ? `, principal=${result.principalId}` : ""})`,
    `Limits: maxProviders=${result.limits.maxProviders}, maxPageSize=${result.limits.maxPageSize}, maxRequestBudget=${result.limits.maxRequestBudget}, maxTotalRequestBudget=${result.limits.maxTotalRequestBudget}, maxTimeoutMs=${result.limits.maxTimeoutMs}${providerTimeouts}`,
  ];
  if (result.summary) {
    lines.push(
      `Selectable search providers: ${result.summary.selectableSearchProviders.join(", ") || "(none)"}`,
    );
    if (result.summary.requiresConfigProviders.length > 0) {
      lines.push(
        `Requires per-request config: ${result.summary.requiresConfigProviders.join(", ")}`,
      );
    }
    if (result.summary.unauthorizedProviders.length > 0) {
      lines.push(
        `Unauthorized (do not select): ${result.summary.unauthorizedProviders.join(", ")}`,
      );
    }
  }
  for (const p of result.providers) lines.push(formatProviderEntry(p));
  return boundText(lines.join("\n"), maxChars, secrets, maxBytes);
}

function formatPlanProviderLine(
  p: NonNullable<ValidateRequestResult["planSummary"]>["providers"][number],
): string {
  const localOnly = p.unsupportedLocalOnlyFilters ?? p.localOnlyFilters;
  const filterParts: string[] = [];
  if (p.upstreamFilters.length) {
    filterParts.push(`upstream=[${p.upstreamFilters.join(",")}]`);
  }
  if (p.withheldForRecallFilters.length) {
    filterParts.push(
      `withheldForRecall=[${p.withheldForRecallFilters.join(",")}]`,
    );
  }
  if (localOnly.length) filterParts.push(`localOnly=[${localOnly.join(",")}]`);
  const strategy = p.strategy ? `, strategy=${p.strategy}` : "";
  const scopes = p.configuredScopes
    ? `, scopes=[${p.configuredScopes.join(",")}]`
    : "";
  const filters = filterParts.length ? `, ${filterParts.join(", ")}` : "";
  return `  - ${p.id}: units=${p.plannedUnits}, budget=${p.effectiveBudget}, sufficient=${p.budgetSufficient}${strategy}${scopes}${filters}`;
}

function appendValidationLimits(
  lines: string[],
  lim: ValidateRequestResult["effectiveLimits"],
): void {
  if (!lim) return;
  const extras: string[] = [];
  if (lim.providerTimeouts) {
    extras.push(`providerTimeouts=${JSON.stringify(lim.providerTimeouts)}`);
  }
  if (lim.projection) extras.push(`projection=${lim.projection}`);
  if (lim.maxResponseBytes !== undefined) {
    extras.push(`maxResponseBytes=${lim.maxResponseBytes}`);
  }
  if (extras.length > 0) {
    lines.push(`Effective overrides: ${extras.join(", ")}`);
  }
}

function appendValidationIssues(
  lines: string[],
  issues: ValidateRequestResult["issues"],
): void {
  if (issues.length === 0) return;
  lines.push("Issues:");
  for (const issue of issues) {
    const loc = issue.path ? ` (${issue.path})` : "";
    lines.push(
      `  - [${issue.severity}/${issue.scope}] ${issue.code}${loc}: ${sanitizeLine(issue.message)}`,
    );
  }
}

export function formatValidateRequestText(
  result: ValidateRequestResult,
  maxChars: number,
  secrets: readonly string[],
  maxBytes?: number,
): string {
  const lines: string[] = [
    `Poros request validation: ${result.valid ? "VALID" : "INVALID"} (mode=${result.executionMode}, local=${result.validationScope.local}, gateway=${result.validationScope.gateway})`,
  ];
  if (result.validationScope.gatewaySkippedReason) {
    lines.push(
      `Gateway validation note: ${sanitizeLine(result.validationScope.gatewaySkippedReason)}`,
    );
  }
  if (result.planSummary) {
    lines.push(
      `Plan: totalPlannedUnits=${result.planSummary.totalPlannedUnits}, totalBudgetSufficient=${result.planSummary.totalBudgetSufficient}`,
    );
    for (const p of result.planSummary.providers) {
      lines.push(formatPlanProviderLine(p));
    }
  }
  appendValidationLimits(lines, result.effectiveLimits);
  appendValidationIssues(lines, result.issues);
  return boundText(lines.join("\n"), maxChars, secrets, maxBytes);
}

export function formatCapabilitiesText(
  result: AgentCapabilitiesResult,
  maxChars: number,
  secrets: readonly string[],
  maxBytes?: number,
): string {
  const providerTimeouts = result.limits.hostBounds.providerMaxTimeoutMs
    ? `, providerMaxTimeoutMs=${JSON.stringify(result.limits.hostBounds.providerMaxTimeoutMs)}`
    : "";
  const lines: string[] = [
    `Poros v${result.porosVersion} (schemaVersion=${result.schemaVersion}, mode=${result.executionMode})`,
    `Available modes: ${result.availableExecutionModes.join(", ")}`,
    ...(result.responseProjections
      ? [
          `Projections: ${result.responseProjections.join(", ")}${result.recommendedResponseByteBudgets ? ` | Recommended byte budgets: ${result.recommendedResponseByteBudgets.join(", ")}` : ""}`,
        ]
      : []),
    `Auth: required=${result.authentication.required}, scheme=${result.authentication.scheme}, source=${result.authentication.credentialSource}, oauthSupported=${result.authentication.oauthSupported}`,
    result.authentication.oauthExtensionBoundary,
    `Host bounds: maxProviders=${result.limits.hostBounds.maxProviders}, maxResults=${result.limits.hostBounds.maxResults}, maxRequestBudget=${result.limits.hostBounds.maxRequestBudget}, maxTotalRequestBudget=${result.limits.hostBounds.maxTotalRequestBudget}, maxTimeoutMs=${result.limits.hostBounds.maxTimeoutMs}${providerTimeouts}, maxDeadlineMs=${result.limits.hostBounds.maxDeadlineMs}`,
    `Tools: ${result.tools.map((t) => t.name).join(", ")}`,
  ];
  return boundText(lines.join("\n"), maxChars, secrets, maxBytes);
}

function redactErrorDetails(
  value: unknown,
  secrets: readonly string[],
): unknown {
  if (typeof value === "string") return redactSecretText(value, secrets);
  if (Array.isArray(value)) {
    return value.map((item) => redactErrorDetails(item, secrets));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactErrorDetails(v, secrets);
    }
    return out;
  }
  return value;
}

export function formatToolErrorPayload(
  code: string,
  message: string,
  secrets: readonly string[],
  extra?: {
    retryable?: boolean;
    retryAfterMs?: number;
    details?: Record<string, unknown>;
  },
): string {
  return JSON.stringify({
    schemaVersion: 1,
    error: {
      code,
      message: redactSecretText(message, secrets),
      retryable: extra?.retryable ?? false,
      ...(extra?.retryAfterMs !== undefined
        ? { retryAfterMs: extra.retryAfterMs }
        : {}),
      ...(extra?.details !== undefined
        ? { details: redactErrorDetails(extra.details, secrets) }
        : {}),
    },
  });
}
