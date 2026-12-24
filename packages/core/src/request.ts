import type { LlmSelection } from "./expansion.js";
import type { ProviderExecutionUnit } from "./provider.js";
import { z } from "zod";

export const text = z.string().trim().min(1);
export const queryText = text.max(512);
const filterTerm = text.max(128);
export const timestamp = z.iso.datetime({ offset: true });
export const providerId = z.string().regex(/^[a-z][a-z0-9-]*$/);
export const employmentType = z.enum([
  "full-time",
  "part-time",
  "contract",
  "temporary",
  "internship",
  "freelance",
  "contract-to-hire",
  "paid-open-source",
]);
const terms = z.array(filterTerm).min(1).max(25);
export const unknownPolicySchema = z.enum([
  "strict",
  "confirmed-only",
  "include",
]);
export type UnknownPolicy = z.infer<typeof unknownPolicySchema>;
const baseFilterSchema = z.strictObject({
  locations: terms.optional(),
  geoRestrictions: terms.optional(),
  employmentTypes: z.array(employmentType).min(1).max(8).optional(),
  remote: z.boolean().optional(),
  visaSponsorship: z.boolean().optional(),
  language: text.max(32).optional(),
  includeKeywords: terms.optional(),
  excludeKeywords: terms.optional(),
  publishedFrom: timestamp.optional(),
  publishedUntil: timestamp.optional(),
  unknownPolicy: unknownPolicySchema.optional(),
});
export const filterSchema = baseFilterSchema.refine(
  ({ publishedFrom, publishedUntil }) =>
    !publishedFrom ||
    !publishedUntil ||
    Date.parse(publishedFrom) <= Date.parse(publishedUntil),
  "Publication range must be ordered",
);
export const upstreamFilterKeySchema = baseFilterSchema
  .omit({ unknownPolicy: true })
  .keyof();
export type UpstreamFilterKey = z.infer<typeof upstreamFilterKeySchema>;

export const rankingCriterionSchema = z.enum([
  "queryRelevance",
  "titleRelevance",
  "skills",
  "employmentTypes",
  "locations",
  "geoRestrictions",
  "remote",
  "timezones",
  "workingHourOverlap",
  "seniority",
  "visaSponsorship",
  "recency",
  "evidenceQuality",
  "sourceReliability",
  "eligibilityCertainty",
]);
export type RankingCriterion = z.infer<typeof rankingCriterionSchema>;
export const rankingModeSchema = z.enum(["augment", "replace"]);
export type RankingMode = z.infer<typeof rankingModeSchema>;
export const rankingWeightsSchema = z.partialRecord(
  rankingCriterionSchema,
  z.number().finite().positive().max(1_000_000),
);
export const searchRequestSchema = z.strictObject({
  query: queryText,
  filters: filterSchema.optional(),
  preferences: z
    .strictObject({
      mode: rankingModeSchema.optional(),
      skills: terms.optional(),
      employmentTypes: z.array(employmentType).min(1).max(8).optional(),
      locations: terms.optional(),
      geoRestrictions: terms.optional(),
      remote: z.boolean().optional(),
      visaSponsorship: z.boolean().optional(),
      timezones: terms.optional(),
      workingHourOverlap: terms.optional(),
      seniority: filterTerm.optional(),
      preferRecent: z.boolean().optional(),
      preferQueryRelevance: z.boolean().optional(),
      preferTitleRelevance: z.boolean().optional(),
      preferEvidenceQuality: z.boolean().optional(),
      preferSourceReliability: z.boolean().optional(),
      preferEligibilityCertainty: z.boolean().optional(),
      weights: rankingWeightsSchema.optional(),
    })
    .optional(),
});

export const EXECUTION_LIMITS = {
  maxProviders: 32,
  maxConcurrency: 32,
  maxResults: 500,
  maxCandidates: 5000,
  maxPageSize: 250,
  maxCandidatesPerProvider: 2500,
  maxRequestBudget: 50,
  maxTotalRequestBudget: 200,
  maxPlannedUnitsPerProvider: 50,
  maxTotalPlannedUnits: 200,
  maxRetries: 5,
  maxTimeoutMs: 120_000,
  maxDeadlineMs: 300_000,
} as const;

export const executionPolicySchema = z.strictObject({
  concurrency: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxConcurrency)
    .default(3),
  maxResults: z.int().positive().max(EXECUTION_LIMITS.maxResults).default(25),
  maxCandidates: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxCandidates)
    .optional(),
  providerPageSize: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxPageSize)
    .optional(),
  maxCandidatesPerProvider: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxCandidatesPerProvider)
    .optional(),
  timeoutMs: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxTimeoutMs)
    .default(8000),
  deadlineMs: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxDeadlineMs)
    .default(30000),
  retries: z.int().nonnegative().max(EXECUTION_LIMITS.maxRetries).default(1),
  retryJitterRatio: z.number().min(0).max(1).default(0),
  requestBudget: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxRequestBudget)
    .default(3),
  totalRequestBudget: z
    .int()
    .positive()
    .max(EXECUTION_LIMITS.maxTotalRequestBudget)
    .optional(),
  providerBudgets: z
    .record(
      providerId,
      z.int().positive().max(EXECUTION_LIMITS.maxRequestBudget),
    )
    .default({}),
  providerTimeouts: z
    .record(providerId, z.int().positive().max(EXECUTION_LIMITS.maxTimeoutMs))
    .default({}),
});

export interface ExecutionPolicyBounds {
  maxConcurrency?: number;
  maxResults?: number;
  maxCandidates?: number;
  maxProviderPageSize?: number;
  maxRequestBudget?: number;
  maxTotalRequestBudget?: number;
  maxRetries?: number;
  maxTimeoutMs?: number;
  maxProviderTimeoutMs?: number;
  providerMaxTimeouts?: Readonly<Record<string, number>>;
  maxDeadlineMs?: number;
}

/**
 * Stricter default policy envelope recommended for multi-tenant
 * Trusted Gateway deployments (distinct from local CLI limits).
 */
export const HOSTED_EXECUTION_BOUNDS: Readonly<
  Required<Omit<ExecutionPolicyBounds, "providerMaxTimeouts">> &
    Pick<ExecutionPolicyBounds, "providerMaxTimeouts">
> = {
  maxConcurrency: 6,
  maxResults: 100,
  maxCandidates: 500,
  maxProviderPageSize: 50,
  maxRequestBudget: 5,
  maxTotalRequestBudget: 25,
  maxRetries: 2,
  maxTimeoutMs: 10_000,
  maxProviderTimeoutMs: 25_000,
  providerMaxTimeouts: {
    serpapi: 20_000,
  },
  maxDeadlineMs: 30_000,
};

/**
 * Clamp a validated ExecutionPolicy against host-enforced upper bounds so
 * untrusted callers cannot exceed hosted resource ceilings.
 */
export function enforceExecutionPolicyBounds(
  policy: ExecutionPolicy,
  bounds: ExecutionPolicyBounds,
): ExecutionPolicy {
  const clamp = (value: number, limit?: number) =>
    limit === undefined ? value : Math.min(value, limit);
  const clampedBudgets: Record<string, number> = {};
  for (const [id, budget] of Object.entries(policy.providerBudgets)) {
    clampedBudgets[id] = clamp(budget, bounds.maxRequestBudget);
  }
  const boundedDeadlineMs = clamp(policy.deadlineMs, bounds.maxDeadlineMs);
  const clampedTimeouts: Record<string, number> = {};
  for (const [id, timeout] of Object.entries(policy.providerTimeouts)) {
    const providerSpecificLimit =
      bounds.providerMaxTimeouts &&
      Object.hasOwn(bounds.providerMaxTimeouts, id)
        ? bounds.providerMaxTimeouts[id]
        : bounds.maxTimeoutMs;
    const hardCeiling =
      bounds.maxProviderTimeoutMs !== undefined &&
      providerSpecificLimit !== undefined
        ? Math.min(providerSpecificLimit, bounds.maxProviderTimeoutMs)
        : (providerSpecificLimit ?? bounds.maxProviderTimeoutMs);
    clampedTimeouts[id] = Math.min(
      clamp(timeout, hardCeiling),
      boundedDeadlineMs,
    );
  }
  const maxTotal = bounds.maxTotalRequestBudget;
  return {
    ...policy,
    concurrency: clamp(policy.concurrency, bounds.maxConcurrency),
    maxResults: clamp(policy.maxResults, bounds.maxResults),
    ...(policy.maxCandidates !== undefined
      ? { maxCandidates: clamp(policy.maxCandidates, bounds.maxCandidates) }
      : bounds.maxCandidates !== undefined
        ? { maxCandidates: bounds.maxCandidates }
        : {}),
    ...(policy.providerPageSize !== undefined
      ? {
          providerPageSize: clamp(
            policy.providerPageSize,
            bounds.maxProviderPageSize,
          ),
        }
      : {}),
    ...(policy.maxCandidatesPerProvider !== undefined
      ? {
          maxCandidatesPerProvider: clamp(
            policy.maxCandidatesPerProvider,
            bounds.maxCandidates,
          ),
        }
      : {}),
    timeoutMs: clamp(policy.timeoutMs, bounds.maxTimeoutMs),
    deadlineMs: boundedDeadlineMs,
    retries: clamp(policy.retries, bounds.maxRetries),
    requestBudget: clamp(policy.requestBudget, bounds.maxRequestBudget),
    ...(policy.totalRequestBudget !== undefined
      ? { totalRequestBudget: clamp(policy.totalRequestBudget, maxTotal) }
      : maxTotal !== undefined
        ? { totalRequestBudget: maxTotal }
        : {}),
    providerBudgets: clampedBudgets,
    providerTimeouts: clampedTimeouts,
  };
}

export type ExecutionPolicy = z.infer<typeof executionPolicySchema>;
export type SearchRequest = z.infer<typeof searchRequestSchema>;
export type SearchFilters = z.infer<typeof filterSchema>;
export interface SearchQuery {
  text: string;
  filters: SearchFilters;
}
export interface SearchPlan {
  llm?: LlmSelection;
  referenceTime: string;
  providers: {
    id: string;
    queries: SearchQuery[];
    strategy?: string;
    configuredScopes?: string[];
    units?: ProviderExecutionUnit[];
  }[];
  policy: ExecutionPolicy;
}
