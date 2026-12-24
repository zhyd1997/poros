import { followUpSchema, observationsSchema } from "@workspace/core/follow-up";
import {
  executionProfileSchema,
  HOSTED_EXECUTION_BOUNDS,
  filterSchema,
  jobOpportunitySchema,
  upstreamFilterKeySchema,
} from "@workspace/core";
import { z } from "zod";
import {
  GATEWAY_CONTRACT_VERSION,
  gatewayContractVersionSchema,
} from "./compatibility.js";

export const GATEWAY_API_VERSION = "v1" as const;

export const GATEWAY_LIMITS = {
  maxRequestBodyBytes: 64 * 1024,
  maxResponseBodyBytes: 2 * 1024 * 1024,
  maxPageSize: HOSTED_EXECUTION_BOUNDS.maxProviderPageSize,
  maxTimeoutMs: HOSTED_EXECUTION_BOUNDS.maxTimeoutMs,
  maxProviderTimeoutMs: HOSTED_EXECUTION_BOUNDS.maxProviderTimeoutMs,
  maxSearchableContentChars: 32_768,
  maxGreenhouseBoards: 10,
  maxAuthorizationHeaderBytes: 600,
} as const;

export const FORBIDDEN_CLIENT_OPTION_KEYS = new Set([
  "apikey",
  "api_key",
  "token",
  "secret",
  "secretname",
  "secret_name",
  "credential",
  "credentials",
  "credentialenvvar",
  "credential_env_var",
  "credentialbinding",
  "credential_binding",
  "credentialname",
  "credential_name",
  "baseurl",
  "base_url",
  "url",
  "endpoint",
  "host",
  "origin",
  "headers",
  "authorization",
  "__proto__",
  "constructor",
  "prototype",
]);

export const gatewayProviderIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/)
  .max(64);

export const gatewayOperationSchema = z.enum(["search", "expand"]);
export type GatewayOperation = z.infer<typeof gatewayOperationSchema>;

export const gatewayProviderCategorySchema = z.enum([
  "job-search",
  "web-search",
  "ats",
  "fixture",
  "llm",
]);
export type GatewayProviderCategory = z.infer<
  typeof gatewayProviderCategorySchema
>;

/**
 * Safe, bounded deployment identity fields shared by health/capabilities.
 * Never include account IDs, Secrets Store IDs, credentials, or policies.
 */
export const serviceIdentityFieldsSchema = z.strictObject({
  service: z.string().trim().min(1).max(64).optional(),
  appVersion: z.string().trim().min(1).max(32).optional(),
  contractVersion: gatewayContractVersionSchema.optional(),
  gitSha: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{7,64}$/i)
    .optional(),
  buildId: z.string().trim().min(1).max(128).optional(),
  workerVersionId: z.string().trim().min(1).max(128).optional(),
});
export type ServiceIdentityFields = z.infer<typeof serviceIdentityFieldsSchema>;

export const healthResponseSchema = z.strictObject({
  status: z.literal("ok"),
  apiVersion: z.literal(GATEWAY_API_VERSION),
  service: serviceIdentityFieldsSchema.shape.service,
  appVersion: serviceIdentityFieldsSchema.shape.appVersion,
  contractVersion: serviceIdentityFieldsSchema.shape.contractVersion,
  gitSha: serviceIdentityFieldsSchema.shape.gitSha,
  buildId: serviceIdentityFieldsSchema.shape.buildId,
  workerVersionId: serviceIdentityFieldsSchema.shape.workerVersionId,
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/**
 * MCP Worker public health payload. Keeps legacy `version` for backward
 * compatibility while exposing the shared identity fields.
 */
export const mcpHealthResponseSchema = z.strictObject({
  status: z.literal("ok"),
  service: z.string().trim().min(1).max(64),
  version: z.string().trim().min(1).max(32),
  appVersion: serviceIdentityFieldsSchema.shape.appVersion,
  contractVersion: serviceIdentityFieldsSchema.shape.contractVersion,
  gitSha: serviceIdentityFieldsSchema.shape.gitSha,
  buildId: serviceIdentityFieldsSchema.shape.buildId,
  workerVersionId: serviceIdentityFieldsSchema.shape.workerVersionId,
});
export type McpHealthResponse = z.infer<typeof mcpHealthResponseSchema>;

export const providerCapabilitiesSummarySchema = z.strictObject({
  pagination: z.boolean(),
  filters: z.array(upstreamFilterKeySchema),
  inclusiveSafeFilters: z.array(upstreamFilterKeySchema).optional(),
});

export const gatewayProviderCapabilitySchema = z.strictObject({
  id: gatewayProviderIdSchema,
  category: gatewayProviderCategorySchema,
  operations: z.array(gatewayOperationSchema).min(1),
  capabilities: providerCapabilitiesSummarySchema.optional(),
  available: z
    .boolean()
    .describe(
      "Server-configured provider availability for this environment; does not verify live upstream connectivity.",
    ),
  unavailableReason: z.string().trim().min(1).max(200).optional(),
  requiresConfig: z.boolean().default(false),
  fixture: z.boolean().default(false),
  quotaUnits: z.partialRecord(gatewayOperationSchema, z.int().positive()),
  allowedModels: z.array(z.string().trim().min(1).max(128)).optional(),
});
export type GatewayProviderCapability = z.infer<
  typeof gatewayProviderCapabilitySchema
>;

export const capabilitiesResponseSchema = z.strictObject({
  apiVersion: z.literal(GATEWAY_API_VERSION),
  principalId: z.string().trim().min(1).max(128),
  allowedProfiles: executionProfileSchema.array().max(3).optional(),
  providers: z.array(gatewayProviderCapabilitySchema),
  limits: z.strictObject({
    maxRequestBodyBytes: z.int().positive(),
    maxResponseBodyBytes: z.int().positive(),
    maxPageSize: z.int().positive(),
    maxTimeoutMs: z.int().positive(),
    providerMaxTimeoutMs: z
      .record(
        gatewayProviderIdSchema,
        z.int().positive().max(GATEWAY_LIMITS.maxProviderTimeoutMs),
      )
      .optional(),
  }),
  contractVersion: serviceIdentityFieldsSchema.shape.contractVersion,
  appVersion: serviceIdentityFieldsSchema.shape.appVersion,
  gitSha: serviceIdentityFieldsSchema.shape.gitSha,
  buildId: serviceIdentityFieldsSchema.shape.buildId,
  service: serviceIdentityFieldsSchema.shape.service,
});
export type CapabilitiesResponse = z.infer<typeof capabilitiesResponseSchema>;

/** Default contract version advertised by current Gateway builds. */
export const CURRENT_GATEWAY_CONTRACT_VERSION = GATEWAY_CONTRACT_VERSION;

const searchQueryPayloadSchema = z.strictObject({
  text: z.string().trim().min(1).max(512),
  filters: filterSchema.default({}),
});

const executionUnitPayloadSchema = z.strictObject({
  id: z.string().trim().min(1).max(128),
  group: z.string().trim().min(1).max(64).optional(),
});

function hasSafeOptionStructure(
  value: unknown,
  depth = 0,
  budget = { keys: 0 },
): boolean {
  if (depth > 4) return false;
  if (value === null || value === undefined) return true;
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    if (value.length > 100) return false;
    return value.every((item) =>
      hasSafeOptionStructure(item, depth + 1, budget),
    );
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, nested] of entries) {
      budget.keys++;
      if (budget.keys > 64) return false;
      if (
        key.length === 0 ||
        key.length > 64 ||
        FORBIDDEN_CLIENT_OPTION_KEYS.has(key.toLowerCase())
      ) {
        return false;
      }
      if (!hasSafeOptionStructure(nested, depth + 1, budget)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

const safeClientOptionsSchema = z
  .record(z.string().min(1).max(64), z.unknown())
  .and(
    z
      .unknown()
      .refine(
        (record) =>
          record !== null &&
          typeof record === "object" &&
          !Array.isArray(record) &&
          hasSafeOptionStructure(record),
        "Options must not specify upstream endpoints, headers, credentials, or unsafe nested structures",
      ),
  );

export const searchExecuteInputSchema = z.strictObject({
  query: searchQueryPayloadSchema,
  cursor: z.string().trim().min(1).max(1024).nullable().default(null),
  limit: z.int().positive().max(GATEWAY_LIMITS.maxPageSize).default(25),
  timeoutMs: z
    .int()
    .min(100)
    .max(GATEWAY_LIMITS.maxProviderTimeoutMs)
    .optional(),
  followUp: followUpSchema.optional(),
  unit: executionUnitPayloadSchema.optional(),
  options: safeClientOptionsSchema.optional(),
});
export type SearchExecuteInput = z.infer<typeof searchExecuteInputSchema>;

export const expandExecuteInputSchema = z.strictObject({
  query: z.string().trim().min(1).max(512),
  model: z.string().trim().min(1).max(128),
});
export type ExpandExecuteInput = z.infer<typeof expandExecuteInputSchema>;

export const searchExecuteRequestSchema = z.strictObject({
  operation: z.literal("search"),
  input: searchExecuteInputSchema,
});
export type SearchExecuteRequest = z.infer<typeof searchExecuteRequestSchema>;

export const expandExecuteRequestSchema = z.strictObject({
  operation: z.literal("expand"),
  input: expandExecuteInputSchema,
});
export type ExpandExecuteRequest = z.infer<typeof expandExecuteRequestSchema>;

export const gatewayExecuteRequestSchema = z.discriminatedUnion("operation", [
  searchExecuteRequestSchema,
  expandExecuteRequestSchema,
]);
export type GatewayExecuteRequest = z.infer<typeof gatewayExecuteRequestSchema>;

const nonNegativeInt = z.int().nonnegative();
const costSchema = z.strictObject({
  amount: z.number().nonnegative(),
  currency: z.string().regex(/^[A-Z]{3}$/),
});
const estimatedCostSchema = costSchema.extend({
  basis: z.string().trim().min(1).max(128),
});

export const gatewayUsageMetricsSchema = z.strictObject({
  requests: nonNegativeInt,
  retries: nonNegativeInt,
  modelInvocations: nonNegativeInt,
  inputTokens: nonNegativeInt.nullable(),
  outputTokens: nonNegativeInt.nullable(),
  reportedCost: costSchema.nullable(),
  estimatedCost: estimatedCostSchema.nullable(),
});

export const gatewaySearchErrorSchema = z.strictObject({
  stage: z.enum(["query-expansion", "publication-verification"]).optional(),
  provider: gatewayProviderIdSchema.nullable(),
  scope: z.string().trim().min(1).max(64).optional(),
  code: z.enum([
    "invalid-response",
    "unauthorized",
    "rate-limited",
    "timeout",
    "cancelled",
    "unavailable",
    "invalid-request",
  ]),
  message: z.string().trim().min(1).max(256),
  retryable: z.boolean(),
  retryAfterMs: nonNegativeInt.optional(),
});

export const gatewaySearchDataSchema = z.strictObject({
  opportunities: z.array(jobOpportunitySchema).max(GATEWAY_LIMITS.maxPageSize),
  seeds: followUpSchema.shape.urls.optional(),
  observations: observationsSchema.optional(),
  upstreamTotal: z.int().nonnegative().optional(),
  nextCursor: z.string().trim().min(1).max(1024).nullable(),
  errors: z.array(gatewaySearchErrorSchema),
  usage: gatewayUsageMetricsSchema,
  searchableContents: z
    .record(
      z.string().regex(/^\d+$/),
      z.string().max(GATEWAY_LIMITS.maxSearchableContentChars),
    )
    .optional(),
});
export type GatewaySearchData = z.infer<typeof gatewaySearchDataSchema>;

export const gatewayExpandDataSchema = z.strictObject({
  queries: z.array(z.string().trim().min(1).max(512)).max(2),
  usage: z
    .strictObject({
      inputTokens: nonNegativeInt.nullable().optional(),
      outputTokens: nonNegativeInt.nullable().optional(),
      reportedCost: costSchema.nullable().optional(),
      estimatedCost: estimatedCostSchema.nullable().optional(),
    })
    .optional(),
});
export type GatewayExpandData = z.infer<typeof gatewayExpandDataSchema>;

export const gatewayExecuteMetadataSchema = z.strictObject({
  durationMs: nonNegativeInt,
  quotaUnits: nonNegativeInt,
  upstreamDurationMs: nonNegativeInt.optional(),
  timeoutMs: z.int().positive().optional(),
});
export type GatewayExecuteMetadata = z.infer<
  typeof gatewayExecuteMetadataSchema
>;

export const searchExecuteResponseSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(128),
  provider: gatewayProviderIdSchema,
  operation: z.literal("search"),
  data: gatewaySearchDataSchema,
  metadata: gatewayExecuteMetadataSchema,
});
export type SearchExecuteResponse = z.infer<typeof searchExecuteResponseSchema>;

export const expandExecuteResponseSchema = z.strictObject({
  requestId: z.string().trim().min(1).max(128),
  provider: gatewayProviderIdSchema,
  operation: z.literal("expand"),
  data: gatewayExpandDataSchema,
  metadata: gatewayExecuteMetadataSchema,
});
export type ExpandExecuteResponse = z.infer<typeof expandExecuteResponseSchema>;

export const gatewayExecuteResponseSchema = z.discriminatedUnion("operation", [
  searchExecuteResponseSchema,
  expandExecuteResponseSchema,
]);
export type GatewayExecuteResponse = z.infer<
  typeof gatewayExecuteResponseSchema
>;
