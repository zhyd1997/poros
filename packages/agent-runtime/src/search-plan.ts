import type { ExecutionPolicy } from "@workspace/core";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { LlmRuntimeConfig, ProviderConfigEntry } from "./assembly.js";
import type { AgentHostBounds } from "./limits.js";
import type {
  AgentSearchInput,
  ProviderPlanValidation,
  ValidationIssue,
} from "./schemas.js";

export interface SearchAuthorizationDecision {
  readonly providerId: string;
  readonly authorized: boolean;
  readonly available: boolean;
  readonly reason?: string;
}

export interface SearchPlan {
  readonly input: AgentSearchInput;
  readonly selectedProviders: readonly string[];
  readonly mergedOptions: Readonly<Record<string, ProviderConfigEntry>>;
  readonly providerPlans: readonly ProviderPlanValidation[];
  readonly totalPlannedUnits: number;
  readonly effectiveBounds: AgentHostBounds;
  readonly boundedPolicy: ExecutionPolicy;
  readonly providerTimeouts?: Readonly<Record<string, number>>;
  readonly authorization: readonly SearchAuthorizationDecision[];
  readonly projection?: NonNullable<AgentSearchInput["response"]>["projection"];
  readonly issues: readonly ValidationIssue[];
  readonly gatewayCapabilities?: CapabilitiesResponse;
  readonly llmConfig?: LlmRuntimeConfig;
}

export function fatalPlanIssue(
  issues: readonly ValidationIssue[],
): ValidationIssue | undefined {
  return issues.find((issue) => issue.severity === "error");
}
