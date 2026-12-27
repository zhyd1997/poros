import { normalizeEmployerRequisitionId } from "./processing/shared.js";
import type { LlmSelection } from "./expansion.js";
import { z } from "zod";
import { employmentType, providerId, text, timestamp } from "./request.js";
import {
  geoEligibilitySchema,
  hasMeaningfulGeoEligibility,
} from "./geography.js";
import {
  publicationWindowSchema,
  temporalStatusSchema,
  type TemporalStatus,
} from "./temporal.js";

const url = z.url({ protocol: /^https?$/ }).refine((value) => {
  if (!URL.canParse(value)) return false;
  const parsed = new URL(value);
  return !parsed.username && !parsed.password;
}, "URL must omit credentials");
export const fieldStateSchema = z.enum([
  "confirmed",
  "inferred",
  "unknown",
  "conflicting",
]);
export type FieldState = z.infer<typeof fieldStateSchema>;

export const listingAvailabilitySchema = z.enum([
  "open",
  "closed",
  "expired",
  "removed",
  "unknown",
]);
export type ListingAvailability = z.infer<typeof listingAvailabilitySchema>;

const employerRequisitionIdSchema = z
  .string()
  .refine(
    (value) => normalizeEmployerRequisitionId(value) !== null,
    "Invalid employer requisition ID",
  )
  .trim()
  .min(1)
  .max(128);

const sourceSchema = z.strictObject({
  provider: providerId,
  url,
  postingId: text.nullable(),
  // Disputes follow the observed keys, even when sources are reordered.
  postingIdDisputed: z.literal(true).optional(),
  urlDisputed: z.literal(true).optional(),
  employerRequisitionId: employerRequisitionIdSchema.optional(),
  // On merged records, only a source that confirmed its own employer can scope its ID.
  requisitionScopeConfirmed: z.boolean().optional(),
  retrievedAt: timestamp,
  evidence: z.array(
    z.strictObject({
      field: text,
      excerpt: text,
      status: fieldStateSchema.optional(),
    }),
  ),
});
const salary = z
  .strictObject({
    min: z.number().nonnegative().nullable(),
    max: z.number().nonnegative().nullable(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable(),
    period: z.enum(["hour", "day", "week", "month", "year"]).nullable(),
  })
  .refine(
    ({ min, max }) => min === null || max === null || min <= max,
    "Invalid salary range",
  );

const STATEFUL_JOB_FIELDS = new Set([
  "title",
  "language",
  "company",
  "excerpt",
  "locations",
  "remoteEligible",
  "geoRestrictions",
  "geoEligibility",
  "employmentTypes",
  "salary",
  "requiredSkills",
  "publishedAt",
  "updatedAt",
  "applicationUrl",
  "visaSponsorship",
  "timezones",
  "workingHourOverlap",
  "seniority",
]);

function hasKnownValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

export const jobOpportunitySchema = z
  .strictObject({
    /**
     * Optional stable opportunity identity for agent cross-batch deduplication.
     * Hosted projections may attach a deterministic `opp_<hash>` value.
     */
    id: text.optional(),
    applicationUrlDisputed: z.literal(true).optional(),
    // All retained keys of these types are disputed.
    disputedIdentities: z
      .array(z.enum(["posting", "url", "requisition"]))
      .max(3)
      .optional(),
    title: text,
    language: text.nullable().default(null),
    company: text.nullable(),
    excerpt: text.nullable(),
    locations: z.array(text).nullable(),
    remoteEligible: z.boolean().nullable(),
    geoRestrictions: z.array(text).nullable().default(null),
    geoEligibility: geoEligibilitySchema.optional(),
    employmentTypes: z.array(employmentType).nullable(),
    salary: salary.nullable(),
    requiredSkills: z.array(text).nullable(),
    publishedAt: timestamp.nullable(),
    publishedWindow: publicationWindowSchema.optional(),
    updatedAt: timestamp.nullable().default(null),
    listingAvailability: listingAvailabilitySchema.optional(),
    applicationUrl: url.nullable(),
    visaSponsorship: z.boolean().nullable(),
    timezones: z.array(text).nullable(),
    workingHourOverlap: z.array(text).nullable().default(null),
    seniority: text.nullable(),
    fieldStates: z.record(text, fieldStateSchema).optional(),
    sources: z.array(sourceSchema).min(1),
  })
  .superRefine((job, ctx) => {
    if (!job.fieldStates) return;
    for (const [field, state] of Object.entries(job.fieldStates)) {
      if (!STATEFUL_JOB_FIELDS.has(field)) continue;
      const value = job[field as keyof typeof job];
      const known =
        field === "geoEligibility"
          ? hasMeaningfulGeoEligibility(job.geoEligibility)
          : field === "geoRestrictions"
            ? hasKnownValue(value) ||
              hasMeaningfulGeoEligibility(job.geoEligibility)
            : field === "publishedAt"
              ? hasKnownValue(value) ||
                (job.publishedWindow !== undefined &&
                  job.publishedWindow.precision !== "unknown")
              : hasKnownValue(value);
      if ((state === "confirmed" || state === "inferred") && !known) {
        ctx.addIssue({
          code: "custom",
          path: ["fieldStates", field],
          message: `Field '${field}' cannot be '${state}' without a known value`,
        });
      }
    }
  });
export type JobSource = z.infer<typeof sourceSchema>;
export type JobOpportunity = z.infer<typeof jobOpportunitySchema>;

export interface UsageMetrics {
  requests: number;
  retries: number;
  modelInvocations: number;
  inputTokens: number | null;
  outputTokens: number | null;
  reportedCost: { amount: number; currency: string } | null;
  estimatedCost: { amount: number; currency: string; basis: string } | null;
}
export interface SearchError {
  stage?: "query-expansion" | "publication-verification";
  provider: string | null;
  scope?: string;
  code:
    | "invalid-response"
    | "unauthorized"
    | "rate-limited"
    | "timeout"
    | "cancelled"
    | "unavailable"
    | "invalid-request";
  message: string;
  retryable: boolean;
  retryAfterMs?: number;
}
export type ExecutionStopReason =
  | "exhausted"
  | "budget"
  | "candidate-limit"
  | "unauthorized"
  | "timeout"
  | "deadline"
  | "cancelled"
  | "error"
  | "repeated-cursor";
export interface ScopeExecution {
  scope: string;
  status: "complete" | "partial" | "skipped" | "failed";
  plannedUnits: number;
  executedUnits: number;
  attempts: number;
  retrieved: number;
  valid: number;
  stopReason: ExecutionStopReason;
  errorCodes?: SearchError["code"][];
}
export interface ProviderExecution {
  upstreamTotal?: number;
  provider: string;
  status: "complete" | "partial" | "skipped" | "failed";
  latencyMs: number;
  attempts: number;
  retrieved: number;
  valid: number;
  stopReason: ExecutionStopReason;
  usage: UsageMetrics;
  timeoutMs?: number;
  timedOutAttempts?: number;
  strategy?: string;
  plannedUnits?: number;
  executedUnits?: number;
  skippedUnits?: number;
  configuredScopes?: string[];
  scopes?: ScopeExecution[];
}
export interface ExpansionMetadata extends LlmSelection {
  status: "expanded" | "unchanged" | "fallback";
  additionalQueries: number;
  usage: UsageMetrics;
}
export interface VerificationMetadata {
  enabled: boolean;
  attempted: number;
  verified: number;
  skipped: number;
  failed: number;
  requests: number;
  deduplicatedUrls: number;
  stopReason?: "exhausted" | "budget" | "deadline" | "cancelled";
}
export interface ResponseLimitMetadata {
  limited: true;
  reason: "response-byte-limit";
  maxResponseBytes: number;
  originalCount: number;
  returnedCount: number;
  omittedCount: number;
  requestedMaxResponseBytes?: number;
  serializedBytes?: number;
  projection?: "compact" | "standard" | "full";
}
export interface ResultLimitMetadata {
  limited: true;
  reason: "max-results";
  maxResults: number;
  totalMatched: number;
  returnedCount: number;
  omittedCount: number;
}
export interface SearchMetadata {
  expansion?: ExpansionMetadata;
  verification?: VerificationMetadata;
  executionId: string;
  status: "complete" | "partial" | "failed";
  providers: ProviderExecution[];
  counts: {
    retrieved: number;
    valid: number;
    unique: number;
    filteredOut: number;
    returned: number;
  };
  usage: UsageMetrics;
  resultLimit?: ResultLimitMetadata;
  responseLimit?: ResponseLimitMetadata;
}
export interface RankedOpportunity {
  job: JobOpportunity;
  score: number;
  matchStatus: "confirmed" | "uncertain";
  temporalStatus?: TemporalStatus;
  uncertainFields?: string[];
  contributions: { criterion: string; score: number; weight?: number }[];
}
export interface SearchResult {
  schemaVersion: 1;
  opportunities: RankedOpportunity[];
  metadata: SearchMetadata;
  errors: SearchError[];
}
export { temporalStatusSchema, type TemporalStatus };
