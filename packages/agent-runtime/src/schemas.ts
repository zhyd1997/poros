import {
  EXECUTION_LIMITS,
  executionProfileSchema,
  employmentType,
  executionPolicySchema,
  filterCapabilityModeSchema,
  filterSchema,
  jobOpportunitySchema,
  llmSelectionSchema,
  rankingCriterionSchema,
  rankingModeSchema,
  searchRequestSchema,
  temporalStatusSchema,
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
import {
  compactRankedOpportunitySchema,
  responseProjectionSchema,
} from "./projection.js";

export const POROS_VERSION = "0.5.4" as const;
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
  concurrency: executionPolicySchema.shape.concurrency.unwrap().optional(),
  maxResults: executionPolicySchema.shape.maxResults.unwrap().optional(),
  maxCandidates: executionPolicySchema.shape.maxCandidates,
  providerPageSize: executionPolicySchema.shape.providerPageSize,
  maxCandidatesPerProvider:
    executionPolicySchema.shape.maxCandidatesPerProvider,
  timeoutMs: executionPolicySchema.shape.timeoutMs.unwrap().optional(),
  providerTimeouts: z
    .record(
      gatewayProviderIdSchema,
      z.int().min(100).max(EXECUTION_LIMITS.maxTimeoutMs),
    )
    .optional(),
  deadlineMs: executionPolicySchema.shape.deadlineMs.unwrap().optional(),
  retries: executionPolicySchema.shape.retries.unwrap().optional(),
  retryJitterRatio: executionPolicySchema.shape.retryJitterRatio
    .unwrap()
    .optional(),
  requestBudget: executionPolicySchema.shape.requestBudget.unwrap().optional(),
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

export const responseOptionsSchema = z.strictObject({
  projection: responseProjectionSchema
    .optional()
    .describe(
      "Response detail level: 'compact' (recommended for LLM agents), 'standard' (bounded excerpts/evidence), or 'full' (default when omitted).",
    ),
  maxResponseBytes: z
    .int()
    .min(2048)
    .max(16 * 1024 * 1024)
    .optional()
    .describe(
      "Optional caller-requested UTF-8 serialized response byte budget (e.g. 8192, 16384, 32768, 65536), clamped by operator host limits.",
    ),
});
export type ResponseOptions = z.infer<typeof responseOptionsSchema>;

export const verificationOptionsSchema = z.strictObject({
  enabled: z
    .boolean()
    .default(false)
    .describe(
      "Opt-in bounded public-page publication verification for top uncertain/unknown-date candidates (disabled by default).",
    ),
  maxRequests: z
    .int()
    .min(1)
    .max(10)
    .optional()
    .describe(
      "Maximum public-page verification fetches (bounded by host limit).",
    ),
  timeoutMs: z
    .int()
    .min(200)
    .max(10_000)
    .optional()
    .describe("Per-page verification timeout in milliseconds."),
});
export type VerificationOptions = z.infer<typeof verificationOptionsSchema>;

export const agentSearchInputSchema = z.strictObject({
  profile: executionProfileSchema.optional(),
  query: searchRequestSchema.shape.query.describe(
    "Job search query text (1-512 chars; supports English, Chinese, and other languages).",
  ),
  providers: z
    .array(gatewayProviderIdSchema)
    .min(1)
    .max(EXECUTION_LIMITS.maxProviders)
    .optional()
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
      "Optional validated provider-specific options keyed by provider ID (e.g., exa/firecrawl scopeStrategy & scopes, exa opt-in paid discovery and enrichment, greenhouse boards, jobspipe countryCodes, seniorities and includeTotalResults). Never pass credentials or endpoints.",
    ),
  execution: agentExecutionOverridesSchema
    .optional()
    .describe(
      "Optional execution limits, per-provider timeouts, and request budgets (clamped/enforced against host bounds).",
    ),
  response: responseOptionsSchema
    .optional()
    .describe(
      "Optional response projection ('compact' | 'standard' | 'full') and caller UTF-8 byte budget.",
    ),
  verification: verificationOptionsSchema
    .optional()
    .describe(
      "Optional bounded public-page publication-date verification for uncertain candidates (disabled by default).",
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
  "timeout",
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
  timeoutMs: z.int().positive().optional(),
  attempts: z.int().nonnegative(),
  upstreamTotal: z.int().nonnegative().optional(),
  timedOutAttempts: z.int().nonnegative().optional(),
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
  temporalStatus: temporalStatusSchema.optional(),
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
  requestedMaxResponseBytes: z.int().positive().optional(),
  serializedBytes: z.int().nonnegative().optional(),
  projection: responseProjectionSchema.optional(),
  originalCount: z.int().nonnegative(),
  returnedCount: z.int().nonnegative(),
  omittedCount: z.int().nonnegative(),
});
export type ResponseLimit = z.infer<typeof responseLimitSchema>;

export const resultLimitSchema = z.strictObject({
  limited: z.literal(true),
  reason: z.literal("max-results"),
  maxResults: z.int().positive(),
  totalMatched: z.int().nonnegative(),
  returnedCount: z.int().nonnegative(),
  omittedCount: z.int().nonnegative(),
});
export type ResultLimit = z.infer<typeof resultLimitSchema>;

export const verificationMetadataSchema = z.strictObject({
  enabled: z.boolean(),
  attempted: z.int().nonnegative(),
  verified: z.int().nonnegative(),
  skipped: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  requests: z.int().nonnegative(),
  deduplicatedUrls: z.int().nonnegative(),
  stopReason: z
    .enum(["exhausted", "budget", "deadline", "cancelled"])
    .optional(),
});
export type VerificationMetadataSummary = z.infer<
  typeof verificationMetadataSchema
>;

const searchMetadataSchema = z.strictObject({
  expansion: expansionMetadataSchema.optional(),
  executionId: z.string().min(1),
  status: z.enum(["complete", "partial", "failed"]),
  projection: responseProjectionSchema.optional(),
  providers: z.array(providerExecutionSchema),
  counts: z.strictObject({
    retrieved: z.int().nonnegative(),
    valid: z.int().nonnegative(),
    unique: z.int().nonnegative(),
    filteredOut: z.int().nonnegative(),
    returned: z.int().nonnegative(),
  }),
  usage: gatewayUsageMetricsSchema,
  verification: verificationMetadataSchema.optional(),
  resultLimit: resultLimitSchema.optional(),
  responseLimit: responseLimitSchema.optional(),
});

export const searchResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  opportunities: z.array(rankedOpportunitySchema),
  metadata: searchMetadataSchema,
  errors: z.array(gatewaySearchErrorSchema),
});

export const projectedSearchResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  opportunities: z.array(
    z.union([rankedOpportunitySchema, compactRankedOpportunitySchema]),
  ),
  metadata: searchMetadataSchema,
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

export const providerReasonCodeSchema = z.enum([
  "ready",
  "requires-config",
  "missing-credentials",
  "principal-unauthorized",
  "disabled-in-environment",
  "blocked",
]);
export type ProviderReasonCode = z.infer<typeof providerReasonCodeSchema>;

export const providerStatusEntrySchema = z.strictObject({
  id: gatewayProviderIdSchema,
  category: gatewayProviderCategorySchema,
  status: providerAvailabilityStatusSchema,
  reasonCode: providerReasonCodeSchema.optional(),
  supported: z.boolean(),
  authorized: z.boolean(),
  configured: z.boolean(),
  available: z.boolean(),
  requiresConfig: z.boolean(),
  fixture: z.boolean(),
  operations: z.array(gatewayOperationSchema),
  optionNames: z.array(z.string()).optional(),
  capabilities: providerCapabilitiesSummarySchema.optional(),
  filterModes: z
    .partialRecord(upstreamFilterKeySchema, filterCapabilityModeSchema)
    .optional(),
  maxTimeoutMs: z.int().positive().optional(),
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

export const listProvidersSummarySchema = z.strictObject({
  selectableSearchProviders: z.array(gatewayProviderIdSchema),
  requiresConfigProviders: z.array(gatewayProviderIdSchema),
  unauthorizedProviders: z.array(gatewayProviderIdSchema),
  disabledProviders: z.array(gatewayProviderIdSchema),
  blockedProviders: z.array(gatewayProviderIdSchema),
});
export type ListProvidersSummary = z.infer<typeof listProvidersSummarySchema>;

export const listProvidersResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  executionMode: executionModeSchema,
  principalId: z.string().min(1).optional(),
  allowedProfiles: executionProfileSchema.array().optional(),
  summary: listProvidersSummarySchema.optional(),
  providers: z.array(providerStatusEntrySchema),
  limits: z.strictObject({
    maxProviders: z.int().positive(),
    maxPageSize: z.int().positive(),
    maxTimeoutMs: z.int().positive(),
    providerMaxTimeoutMs: z
      .record(gatewayProviderIdSchema, z.int().positive())
      .optional(),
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
  unsupportedLocalOnlyFilters: z.array(upstreamFilterKeySchema).optional(),
  withheldForRecallFilters: z.array(upstreamFilterKeySchema),
  filterModes: z
    .partialRecord(upstreamFilterKeySchema, filterCapabilityModeSchema)
    .optional(),
});
export type ProviderPlanValidation = z.infer<
  typeof providerPlanValidationSchema
>;

export const validateRequestInputSchema = z.looseObject({
  profile: z.unknown().optional(),
  query: z.unknown().optional(),
  providers: z.unknown().optional(),
  filters: z.unknown().optional(),
  preferences: z.unknown().optional(),
  providerOptions: z.unknown().optional(),
  execution: z.unknown().optional(),
  response: z.unknown().optional(),
  verification: z.unknown().optional(),
  llm: z.unknown().optional(),
  checkGateway: z
    .boolean()
    .optional()
    .describe(
      "When running in gateway mode, also check read-only /v1/capabilities authorization and limits (default true; consumes zero upstream credits).",
    ),
});
export type ValidateRequestInput = z.infer<typeof validateRequestInputSchema>;

const gatewayCompatibilitySummarySchema = z.strictObject({
  compatible: z.boolean(),
  clientMinContractVersion: z.string().min(1),
  serverContractVersion: z.string().min(1),
  reason: z.string().min(1).optional(),
});
export type GatewayCompatibilitySummary = z.infer<
  typeof gatewayCompatibilitySummarySchema
>;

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
      providerTimeouts: z
        .record(gatewayProviderIdSchema, z.int().positive())
        .optional(),
      deadlineMs: z.int().positive(),
      maxResponseBytes: z.int().positive().optional(),
      projection: responseProjectionSchema.optional(),
    })
    .optional(),
  gatewayCompatibility: gatewayCompatibilitySummarySchema.optional(),
});
export type ValidateRequestResult = z.infer<typeof validateRequestResultSchema>;

export const agentCapabilitiesInputSchema = z.strictObject({});

export const agentCapabilitiesResultSchema = z.strictObject({
  schemaVersion: z.literal(1),
  porosVersion: z.string().min(1),
  supportedSearchSchemaVersions: z.array(z.int().positive()).min(1),
  executionMode: executionModeSchema,
  availableExecutionModes: z.array(executionModeSchema).min(1),
  responseProjections: z.array(responseProjectionSchema).optional(),
  profiles: z
    .array(
      z.strictObject({
        name: executionProfileSchema,
        providers: z.int(),
        totalRequestBudget: z.int(),
        maxResults: z.int(),
        retries: z.int(),
        projection: responseProjectionSchema,
      }),
    )
    .optional(),
  recommendedResponseByteBudgets: z.array(z.int().positive()).optional(),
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
      maxProviderTimeoutMs: z.int().positive().optional(),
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
      maxProviderTimeoutMs: z.int().positive().optional(),
      providerMaxTimeoutMs: z
        .record(gatewayProviderIdSchema, z.int().positive())
        .optional(),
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
    publicationVerification: z.boolean().optional(),
  }),
  authentication: z.strictObject({
    required: z.boolean(),
    scheme: z.enum(["bearer-token", "oauth", "none"]),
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
