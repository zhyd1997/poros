import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  isGatewayContractCompatible,
  type CapabilitiesResponse,
} from "@workspace/gateway-contracts";
import { findBuiltInProvider } from "@workspace/providers";
import { findBlockedProvider, type ProviderConfigEntry } from "./assembly.js";
import {
  validateHostedProviderOptionCeilings,
  type AgentHostBounds,
} from "./limits.js";
import type { AgentSearchInput, ValidationIssue } from "./schemas.js";
import type { ExecutionPolicy } from "@workspace/core";

export interface GatewayCapabilityCheck {
  readonly compatibility: {
    readonly compatible: boolean;
    readonly clientMinContractVersion: string;
    readonly serverContractVersion: string;
    readonly reason?: string;
  };
  readonly issues: ValidationIssue[];
  readonly effectiveProviderPageSize: number | undefined;
  readonly effectiveTimeoutMs: number;
}

export interface EvaluateGatewayParams {
  readonly input: AgentSearchInput;
  readonly selectedProviders: readonly string[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly boundedPolicy: ExecutionPolicy;
  readonly hostBounds: AgentHostBounds;
  readonly existingIssues: readonly ValidationIssue[];
  readonly capabilities: CapabilitiesResponse;
}

function checkGatewayProviders(
  selectedProviders: readonly string[],
  capMap: Map<string, CapabilitiesResponse["providers"][number]>,
  capabilities: CapabilitiesResponse,
  issues: ValidationIssue[],
): void {
  for (const providerId of selectedProviders) {
    if (findBlockedProvider(providerId) || !findBuiltInProvider(providerId)) {
      continue;
    }
    const cap = capMap.get(providerId);
    if (!cap || !cap.operations.includes("search")) {
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "provider-unauthorized",
        path: "providers",
        provider: providerId,
        message: `Principal '${capabilities.principalId}' is not authorized to search provider '${providerId}' on this Gateway.`,
      });
    } else if (!cap.available) {
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "provider-unavailable",
        path: "providers",
        provider: providerId,
        message:
          cap.unavailableReason ??
          `Provider '${providerId}' is unavailable in this Gateway environment.`,
      });
    }
  }
}

function checkGatewayLimits(
  params: EvaluateGatewayParams,
  issues: ValidationIssue[],
): void {
  const { input, capabilities, hostBounds } = params;
  if (
    input.execution?.providerPageSize !== undefined &&
    input.execution.providerPageSize > capabilities.limits.maxPageSize
  ) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "limit-exceeded",
      path: "execution.providerPageSize",
      message: `providerPageSize (${input.execution.providerPageSize}) exceeds Gateway limit (${capabilities.limits.maxPageSize}).`,
    });
  }
  if (capabilities.limits.maxPageSize < hostBounds.maxProviderPageSize) {
    for (const providerId of params.selectedProviders) {
      if (findBlockedProvider(providerId) || !findBuiltInProvider(providerId)) {
        continue;
      }
      const ceilings = validateHostedProviderOptionCeilings(
        providerId,
        params.mergedOptions[providerId]?.options,
        capabilities.limits.maxPageSize,
      );
      for (const issue of ceilings) {
        const duplicate =
          params.existingIssues.some(
            (e) => e.path === issue.path && e.code === issue.code,
          ) ||
          issues.some((e) => e.path === issue.path && e.code === issue.code);
        if (!duplicate) issues.push({ ...issue, scope: "gateway" });
      }
    }
  }
  if (
    input.execution?.timeoutMs !== undefined &&
    input.execution.timeoutMs > capabilities.limits.maxTimeoutMs
  ) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "limit-exceeded",
      path: "execution.timeoutMs",
      message: `timeoutMs (${input.execution.timeoutMs}) exceeds Gateway limit (${capabilities.limits.maxTimeoutMs}).`,
    });
  }
  for (const [providerId, timeoutMs] of Object.entries(
    input.execution?.providerTimeouts ?? {},
  )) {
    const gwCeiling =
      capabilities.limits.providerMaxTimeoutMs?.[providerId] ??
      capabilities.limits.maxTimeoutMs;
    if (timeoutMs > gwCeiling) {
      issues.push({
        severity: "error",
        scope: "gateway",
        code: "limit-exceeded",
        path: `execution.providerTimeouts.${providerId}`,
        provider: providerId,
        message: `providerTimeouts.${providerId} (${timeoutMs} ms) exceeds Gateway limit (${gwCeiling} ms).`,
      });
    }
  }
}

function checkGatewayLlm(
  input: AgentSearchInput,
  capMap: Map<string, CapabilitiesResponse["providers"][number]>,
  issues: ValidationIssue[],
): void {
  if (!input.llm || input.llm.provider !== "openai-compatible") return;
  const llmCap = capMap.get("openai-compatible");
  if (!llmCap || !llmCap.operations.includes("expand")) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "llm-unauthorized",
      path: "llm",
      message: "Principal is not authorized for Gateway query expansion.",
    });
  } else if (!llmCap.available) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "llm-unavailable",
      path: "llm",
      message:
        llmCap.unavailableReason ?? "Gateway query expansion is disabled.",
    });
  } else if (
    llmCap.allowedModels &&
    !llmCap.allowedModels.includes(input.llm.model)
  ) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "llm-model-not-allowed",
      path: "llm.model",
      message: `Model '${input.llm.model}' is not in the Gateway allowedModels list.`,
    });
  }
}

export function evaluateGatewayCapabilities(
  params: EvaluateGatewayParams,
): GatewayCapabilityCheck {
  const { input, capabilities, hostBounds } = params;
  const issues: ValidationIssue[] = [];
  const compatibility = isGatewayContractCompatible({
    clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
    serverContractVersion: capabilities.contractVersion,
  });
  if (!compatibility.compatible) {
    issues.push({
      severity: "error",
      scope: "gateway",
      code: "protocol-incompatible",
      message:
        compatibility.reason ??
        "Poros client is incompatible with the Gateway contract version.",
    });
  }
  const capMap = new Map(capabilities.providers.map((p) => [p.id, p]));
  checkGatewayProviders(params.selectedProviders, capMap, capabilities, issues);
  checkGatewayLimits(params, issues);
  checkGatewayLlm(input, capMap, issues);

  return {
    compatibility: {
      compatible: compatibility.compatible,
      clientMinContractVersion: compatibility.clientMinContractVersion,
      serverContractVersion: compatibility.serverContractVersion,
      ...(compatibility.reason ? { reason: compatibility.reason } : {}),
    },
    issues,
    effectiveProviderPageSize:
      params.boundedPolicy.providerPageSize !== undefined
        ? Math.min(
            params.boundedPolicy.providerPageSize,
            capabilities.limits.maxPageSize,
          )
        : undefined,
    effectiveTimeoutMs: Math.min(
      params.boundedPolicy.timeoutMs,
      Math.min(hostBounds.maxTimeoutMs, capabilities.limits.maxTimeoutMs),
    ),
  };
}
