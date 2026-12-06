import type { LlmSelection } from "./expansion.js";
import { z } from "zod";

export const text = z.string().trim().min(1);
export const timestamp = z.iso.datetime({ offset: true });
export const providerId = z.string().regex(/^[a-z][a-z0-9-]*$/);
export const employmentType = z.enum([
  "full-time",
  "part-time",
  "contract",
  "freelance",
  "contract-to-hire",
  "paid-open-source",
]);
const terms = z.array(text).min(1);
export const filterSchema = z
  .strictObject({
    locations: terms.optional(),
    employmentTypes: z.array(employmentType).min(1).optional(),
    remote: z.boolean().optional(),
    language: text.optional(),
    includeKeywords: terms.optional(),
    excludeKeywords: terms.optional(),
    publishedFrom: timestamp.optional(),
    publishedUntil: timestamp.optional(),
  })
  .refine(
    ({ publishedFrom, publishedUntil }) =>
      !publishedFrom ||
      !publishedUntil ||
      Date.parse(publishedFrom) <= Date.parse(publishedUntil),
    "Publication range must be ordered",
  );
export const searchRequestSchema = z.strictObject({
  query: text,
  filters: filterSchema.optional(),
  preferences: z
    .strictObject({
      skills: terms.optional(),
      employmentTypes: z.array(employmentType).min(1).optional(),
      locations: terms.optional(),
      remote: z.boolean().optional(),
      timezones: terms.optional(),
      seniority: text.optional(),
      preferRecent: z.boolean().optional(),
    })
    .optional(),
});
export const executionPolicySchema = z.strictObject({
  concurrency: z.int().positive().default(3),
  maxResults: z.int().positive().default(25),
  timeoutMs: z.int().positive().max(2_147_483_647).default(8000),
  deadlineMs: z.int().positive().max(2_147_483_647).default(30000),
  retries: z.int().nonnegative().default(1),
  requestBudget: z.int().positive().default(3),
  providerBudgets: z.record(providerId, z.int().positive()).default({}),
});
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
  providers: { id: string; queries: SearchQuery[] }[];
  policy: ExecutionPolicy;
}
