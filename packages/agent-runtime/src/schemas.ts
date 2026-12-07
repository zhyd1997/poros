import {
  EXECUTION_LIMITS,
  employmentType,
  executionPolicySchema,
  filterSchema,
  jobOpportunitySchema,
  llmSelectionSchema,
  rankingCriterionSchema,
  rankingModeSchema,
  searchRequestSchema,
  unknownPolicySchema,
  upstreamFilterKeySchema,
} from "@workspace/core";
import {
  FORBIDDEN_CLIENT_OPTION_KEYS,
  gatewayOperationSchema,
  gatewayProviderCategorySchema,
  gatewayProviderIdSchema,
  gatewaySearchErrorSchema,
  gatewayUsageMetricsSchema,
  providerCapabilitiesSummarySchema,
} from "@workspace/gateway-contracts";
import { z } from "zod";

export const POROS_VERSION = "0.3.1" as const;
export const AGENT_SCHEMA_VERSION = 1 as const;

export const executionModeSchema = z.enum(["gateway", "direct", "fixture"]);
export type ExecutionMode = z.infer<typeof executionModeSchema>;

const FORBIDDEN_TOP_LEVEL_KEYS = new Set([
  "apikey",
  "api_key",
  "token",
  "gatewaytoken",
  "gateway_token",
  "gatewayurl",
  "gateway_url",
  "authorization",
  "secret",
  "credentials",
  "credential",
  "headers",
  "__proto__",
  "constructor",
  "prototype",
]);

export function findForbiddenOptionKey(
  value: unknown,
  path: string[] = [],
  depth = 0,
  budget = { keys: 0 },
): { reason: "forbidden-key" | "nesting" | "size"; path: string } | null {
  if (depth > 4) {
    return { reason: "nesting", path: path.join(".") || "options" };
  }
  if (value === null || value === undefined) return null;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return null;
  }
  if (Array.isArray(value)) {
    if (value.length > 100) {
      return { reason: "size", path: path.join(".") || "options" };
    }
    for (let i = 0; i < value.length; i++) {
      const issue = findForbiddenOptionKey(
        value[i],
        [...path, String(i)],
        depth + 1,
        budget,
      );
      if (issue) return issue;
    }
    return null;
  }
  if (typeof value === "object") {
    for (const [key, nested] of Object.entries(
      value as Record<string, unknown>,
    )) {
      budget.keys++;
      if (budget.keys > 64) {
        return { reason: "size", path: [...path, key].join(".") };
      }
      if (
        key.length === 0 ||
        key.length > 64 ||
        FORBIDDEN_CLIENT_OPTION_KEYS.has(key.toLowerCase())
      ) {
        return { reason: "forbidden-key", path: [...path, key].join(".") };
      }
      const issue = findForbiddenOptionKey(
        nested,
        [...path, key],
        depth + 1,
        budget,
      );
      if (issue) return issue;
    }
    return null;
  }
  return { reason: "size", path: path.join(".") || "options" };
}

export function findForbiddenTopLevelKeys(raw: unknown): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.keys(raw as Record<string, unknown>).filter((key) =>
    FORBIDDEN_TOP_LEVEL_KEYS.has(key.toLowerCase()),
  );
}

export const safeProviderOptionsSchema = z
  .record(z.string().min(1).max(64), z.unknown())
  .refine(
    (record) => findForbiddenOptionKey(record) === null,
    "Provider options must not contain credentials, endpoints, headers, or unsafe nested keys",
  );
export type SafeProviderOptions = z.infer<typeof safeProviderOptionsSchema>;

export const agentExecutionOverridesSchema = z.strictObject({
  concurrency: executionPolicySchema.shape.concurrency.optional(),
  maxResults: executionPolicySchema.shape.maxResults.optional(),
  maxCandidates: executionPolicySchema.shape.maxCandidates,
  providerPageSize: executionPolicySchema.shape.providerPageSize,
  maxCandidatesPerProvider:
    executionPolicySchema.shape.maxCandidatesPerProvider,
  timeoutMs: executionPolicySchema.shape.timeoutMs.optional(),
  deadlineMs: executionPolicySchema.shape.deadlineMs.optional(),
  retries: executionPolicySchema.shape.retries.optional(),
  retryJitterRatio: executionPolicySchema.shape.retryJitterRatio.optional(),
  requestBudget: executionPolicySchema.shape.requestBudget.optional(),
  totalRequestBudget: executionPolicySchema.shape.totalRequestBudget,
  providerBudgets: z
    .record(
      gatewayProviderIdSchema,
      z.int().positive().max(EXECUTION_LIMITS.maxRequestBudget),
    )
    .optional(),
});
export type AgentExecutionOverrides = z.infer<
  typeof agentExecutionOverridesSchema
>;

export const agentSearchInputSchema = z.strictObject({
  query: searchRequestSchema.shape.query.describe(
    "Job search query text (1-512 chars; supports English, Chinese, and other languages).",
  ),
  providers: z
    .array(gatewayProviderIdSchema)
    .min(1)
    .max(EXECUTION_LIMITS.maxProviders)
    .describe(
      "Explicit list of authorized provider IDs to search (discover via poros_list_providers).",
    ),
  filters: filterSchema
    .optional()
    .describe(
      "Core eligibility filters (locations, geoRestrictions, employmentTypes, remote, visaSponsorship, language, includeKeywords, excludeKeywords, publishedFrom, publishedUntil, unknownPolicy).",
    ),
  preferences: searchRequestSchema.shape.preferences.describe(
    "Core ranking preferences (mode, skills, employmentTypes, locations, geoRestrictions, remote, visaSponsorship, timezones, workingHourOverlap, seniority, prefer* flags, weights).",
  ),
  providerOptions: z
    .record(gatewayProviderIdSchema, safeProviderOptionsSchema)
    .optional()
    .describe(
      "Optional validated provider-specific options keyed by provider ID (e.g., exa/firecrawl scopeStrategy & scopes, greenhouse boards, jobspipe sources). Never pass credentials or endpoints.",
    ),
  execution: agentExecutionOverridesSchema
    .optional()
    .describe(
      "Optional execution limits and request budgets (clamped/enforced against host bounds).",
    ),
  llm: llmSelectionSchema
    .optional()
    .describe(
      "Optional query expansion model selection (only when explicitly configured and authorized).",
    ),
});
export type AgentSearchInput = z.infer<typeof agentSearchInputSchema>;

export const executionStopReasonSchema = z.enum([
  "exhausted",
  "budget",
  "candidate-limit",
  "unauthorized",
  "deadline",
  "cancelled",
  "error",
  "repeated-cursor",
]);

export const scopeExecutionSchema = z.strictObject({
  scope: z.string().min(1),
  status: z.enum(["complete", "partial", "skipped", "failed"]),
  plannedUnits: z.int().nonnegative(),
  executedUnits: z.int().nonnegative(),
  attempts: z.int().nonnegative(),
  retrieved: z.int().nonnegative(),
  valid: z.int().nonnegative(),
  stopReason: executionStopReasonSchema,
  errorCodes: z.array(gatewaySearchErrorSchema.shape.code).optional(),
});

export const providerExecutionSchema = z.strictObject({
  provider: gatewayProviderIdSchema,
  status: z.enum(["complete", "partial", "skipped", "failed"]),
  latencyMs: z.number().nonnegative(),
  attempts: z.int().nonnegative(),
  retrieved: z.int().nonnegative(),
  valid: z.int().nonnegative(),
  stopReason: executionStopReasonSchema,
  usage: gatewayUsageMetricsSchema,
  strategy: z.string().min(1).optional(),
  plannedUnits: z.int().nonnegative().optional(),
  executedUnits: z.int().nonnegative().optional(),
  skippedUnits: z.int().nonnegative().optional(),
  configuredScopes: z.array(z.string().min(1)).optional(),
  scopes: z.array(scopeExecutionSchema).optional(),
});

export const expansionMetadataSchema = llmSelectionSchema.extend({
  status: z.enum(["expanded", "unchanged", "fallback"]),
  additionalQueries: z.int().nonnegative(),
  usage: gatewayUsageMetricsSchema,
});

export const rankedOpportunitySchema = z.strictObject({
  job: jobOpportunitySchema,
  score: z.number(),
  matchStatus: z.enum(["confirmed", "uncertain"]),
  uncertainFields: z.array(z.string().min(1)).optional(),
  contributions: z.array(
    z.strictObject({
      criterion: z.string().min(1),
      score: z.number(),
      weight: z.number().optional(),
    }),
  ),
});

export const responseLimitSchema = z.strictObject({
  limited: z.literal(true),
  reason: z.literal("response-byte-limit"),
  maxResponseBytes: z.int().positive(),
  originalCount: z.int().nonnegative(),
  returnedCount: z.int().nonnegative(),
  omittedCount: z.int().nonnegative(),
});
export type ResponseLimit = z.infer<typeof responseLimitSchema>;

export const searchResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  opportunities: z.array(rankedOpportunitySchema),
  metadata: z.strictObject({
    expansion: expansionMetadataSchema.optional(),
    executionId: z.string().min(1),
    status: z.enum(["complete", "partial", "failed"]),
    providers: z.array(providerExecutionSchema),
    counts: z.strictObject({
      retrieved: z.int().nonnegative(),
      valid: z.int().nonnegative(),
      unique: z.int().nonnegative(),
      filteredOut: z.int().nonnegative(),
      returned: z.int().nonnegative(),
    }),
    usage: gatewayUsageMetricsSchema,
    responseLimit: responseLimitSchema.optional(),
  }),
  errors: z.array(gatewaySearchErrorSchema),
});

export const providerAvailabilityStatusSchema = z.enum([
  "available",
  "requires-config",
  "unauthorized",
  "disabled",
  "blocked",
]);
export type ProviderAvailabilityStatus = z.infer<
  typeof providerAvailabilityStatusSchema
>;

export const providerStatusEntrySchema = z.strictObject({
  id: gatewayProviderIdSchema,
  category: gatewayProviderCategorySchema,
  status: providerAvailabilityStatusSchema,
  supported: z.boolean(),
  authorized: z.boolean(),
  configured: z.boolean(),
  available: z.boolean(),
  requiresConfig: z.boolean(),
  fixture: z.boolean(),
  operations: z.array(gatewayOperationSchema),
  capabilities: providerCapabilitiesSummarySchema.optional(),
  quotaUnits: z
    .partialRecord(gatewayOperationSchema, z.int().positive())
    .optional(),
  allowedModels: z.array(z.string().min(1)).optional(),
  reason: z.string().min(1).optional(),
});
export type ProviderStatusEntry = z.infer<typeof providerStatusEntrySchema>;

export const listProvidersInputSchema = z.strictObject({
  includeUnsupported: z
    .boolean()
    .optional()
    .describe(
      "Include blocked/unsupported providers such as hiringcafe (defaults to true).",
    ),
});
export type ListProvidersInput = z.infer<typeof listProvidersInputSchema>;

export const listProvidersResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  executionMode: executionModeSchema,
  principalId: z.string().min(1).optional(),
  providers: z.array(providerStatusEntrySchema),
  limits: z.strictObject({
    maxProviders: z.int().positive(),
    maxPageSize: z.int().positive(),
    maxTimeoutMs: z.int().positive(),
    maxRequestBudget: z.int().positive(),
    maxTotalRequestBudget: z.int().positive(),
  }),
});
export type ListProvidersResult = z.infer<typeof listProvidersResultSchema>;

export const validationIssueSchema = z.strictObject({
  severity: z.enum(["error", "warning"]),
  scope: z.enum(["local", "gateway"]),
  code: z.string().min(1),
  path: z.string().min(1).optional(),
  provider: z.string().min(1).optional(),
  message: z.string().min(1),
});
export type ValidationIssue = z.infer<typeof validationIssueSchema>;

export const providerPlanValidationSchema = z.strictObject({
  id: gatewayProviderIdSchema,
  strategy: z.string().min(1).optional(),
  configuredScopes: z.array(z.string().min(1)).optional(),
  plannedUnits: z.int().positive(),
  effectiveBudget: z.int().positive(),
  budgetSufficient: z.boolean(),
  upstreamFilters: z.array(upstreamFilterKeySchema),
  localOnlyFilters: z.array(upstreamFilterKeySchema),
  withheldForRecallFilters: z.array(upstreamFilterKeySchema),
});
export type ProviderPlanValidation = z.infer<
  typeof providerPlanValidationSchema
>;

export const validateRequestInputSchema = z.looseObject({
  query: z.unknown().optional(),
  providers: z.unknown().optional(),
  filters: z.unknown().optional(),
  preferences: z.unknown().optional(),
  providerOptions: z.unknown().optional(),
  execution: z.unknown().optional(),
  llm: z.unknown().optional(),
  checkGateway: z
    .boolean()
    .optional()
    .describe(
      "When running in gateway mode, also check read-only /v1/capabilities authorization and limits (default true; consumes zero upstream credits).",
    ),
});
export type ValidateRequestInput = z.infer<typeof validateRequestInputSchema>;

export const validateRequestResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  valid: z.boolean(),
  executionMode: executionModeSchema,
  validationScope: z.strictObject({
    local: z.boolean(),
    gateway: z.boolean(),
    gatewaySkippedReason: z.string().min(1).optional(),
  }),
  issues: z.array(validationIssueSchema),
  planSummary: z
    .strictObject({
      providers: z.array(providerPlanValidationSchema),
      totalPlannedUnits: z.int().nonnegative(),
      effectiveTotalBudget: z.int().positive().optional(),
      totalBudgetSufficient: z.boolean(),
    })
    .optional(),
  effectiveLimits: z
    .strictObject({
      concurrency: z.int().positive(),
      maxResults: z.int().positive(),
      maxCandidates: z.int().positive().optional(),
      providerPageSize: z.int().positive().optional(),
      requestBudget: z.int().positive(),
      totalRequestBudget: z.int().positive().optional(),
      retries: z.int().nonnegative(),
      timeoutMs: z.int().positive(),
      deadlineMs: z.int().positive(),
    })
    .optional(),
});
export type ValidateRequestResult = z.infer<typeof validateRequestResultSchema>;

export const agentCapabilitiesInputSchema = z.strictObject({});

export const agentCapabilitiesResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  porosVersion: z.string().min(1),
  supportedSearchSchemaVersions: z.array(z.int().positive()).min(1),
  executionMode: executionModeSchema,
  availableExecutionModes: z.array(executionModeSchema).min(1),
  filters: z.strictObject({
    supportedKeys: z.array(upstreamFilterKeySchema),
    employmentTypes: z.array(employmentType),
    unknownPolicies: z.array(unknownPolicySchema),
  }),
  preferences: z.strictObject({
    rankingModes: z.array(rankingModeSchema),
    rankingCriteria: z.array(rankingCriterionSchema),
  }),
  limits: z.strictObject({
    core: z.strictObject({
      maxProviders: z.int().positive(),
      maxConcurrency: z.int().positive(),
      maxResults: z.int().positive(),
      maxCandidates: z.int().positive(),
      maxPageSize: z.int().positive(),
      maxRequestBudget: z.int().positive(),
      maxTotalRequestBudget: z.int().positive(),
      maxPlannedUnitsPerProvider: z.int().positive(),
      maxTotalPlannedUnits: z.int().positive(),
      maxRetries: z.int().nonnegative(),
      maxTimeoutMs: z.int().positive(),
      maxDeadlineMs: z.int().positive(),
    }),
    hostBounds: z.strictObject({
      maxProviders: z.int().positive(),
      maxConcurrency: z.int().positive(),
      maxResults: z.int().positive(),
      maxCandidates: z.int().positive(),
      maxProviderPageSize: z.int().positive(),
      maxRequestBudget: z.int().positive(),
      maxTotalRequestBudget: z.int().positive(),
      maxRetries: z.int().nonnegative(),
      maxTimeoutMs: z.int().positive(),
      maxDeadlineMs: z.int().positive(),
      maxRequestBytes: z.int().positive(),
      maxResponseBytes: z.int().positive(),
    }),
  }),
  tools: z.array(
    z.strictObject({
      name: z.string().min(1),
      readOnly: z.boolean(),
      consumesUpstreamCredits: z.boolean(),
      description: z.string().min(1),
    }),
  ),
  optionalFeatures: z.strictObject({
    queryExpansion: z.boolean(),
    scopeAwareDiscovery: z.boolean(),
    webDiscoveryScopes: z.array(z.string().min(1)),
    fixtureMode: z.boolean(),
  }),
  authentication: z.strictObject({
    required: z.boolean(),
    scheme: z.enum(["bearer-token", "none"]),
    credentialSource: z.enum([
      "http-authorization-header",
      "runtime-environment",
      "none",
    ]),
    oauthSupported: z.boolean(),
    oauthExtensionBoundary: z.string().min(1),
  }),
});
export type AgentCapabilitiesResult = z.infer<
  typeof agentCapabilitiesResultSchema
>;
