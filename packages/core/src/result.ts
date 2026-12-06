import type { LlmSelection } from "./expansion.js";
import { z } from "zod";
import { employmentType, providerId, text, timestamp } from "./request.js";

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

const sourceSchema = z.strictObject({
  provider: providerId,
  url,
  postingId: text.nullable(),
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

export const jobOpportunitySchema = z.strictObject({
  title: text,
  language: text.nullable().default(null),
  company: text.nullable(),
  excerpt: text.nullable(),
  locations: z.array(text).nullable(),
  remoteEligible: z.boolean().nullable(),
  geoRestrictions: z.array(text).nullable().default(null),
  employmentTypes: z.array(employmentType).nullable(),
  salary: salary.nullable(),
  requiredSkills: z.array(text).nullable(),
  publishedAt: timestamp.nullable(),
  updatedAt: timestamp.nullable().default(null),
  applicationUrl: url.nullable(),
  visaSponsorship: z.boolean().nullable(),
  timezones: z.array(text).nullable(),
  workingHourOverlap: z.array(text).nullable().default(null),
  seniority: text.nullable(),
  fieldStates: z.record(text, fieldStateSchema).optional(),
  sources: z.array(sourceSchema).min(1),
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
  stage?: "query-expansion";
  provider: string | null;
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
export interface ProviderExecution {
  provider: string;
  status: "complete" | "partial" | "failed";
  latencyMs: number;
  attempts: number;
  retrieved: number;
  valid: number;
  stopReason:
    | "exhausted"
    | "budget"
    | "deadline"
    | "cancelled"
    | "error"
    | "repeated-cursor";
  usage: UsageMetrics;
}
export interface ExpansionMetadata extends LlmSelection {
  status: "expanded" | "unchanged" | "fallback";
  additionalQueries: number;
  usage: UsageMetrics;
}
export interface SearchMetadata {
  expansion?: ExpansionMetadata;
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
}
export interface RankedOpportunity {
  job: JobOpportunity;
  score: number;
  matchStatus: "confirmed" | "uncertain";
  uncertainFields?: string[];
  contributions: { criterion: string; score: number; weight?: number }[];
}
export interface SearchResult {
  schemaVersion: 1;
  opportunities: RankedOpportunity[];
  metadata: SearchMetadata;
  errors: SearchError[];
}
