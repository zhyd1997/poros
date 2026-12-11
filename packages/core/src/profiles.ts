import { z } from "zod";
export const executionProfileSchema = z.enum(["quick", "standard", "deep"]);
export type ExecutionProfile = z.infer<typeof executionProfileSchema>;
export const executionProfiles = {
  quick: {
    providers: 1,
    totalRequestBudget: 1,
    retries: 0,
    maxResults: 10,
    projection: "compact",
  },
  standard: {
    providers: 3,
    totalRequestBudget: 6,
    retries: 1,
    maxResults: 25,
    projection: "compact",
  },
  deep: {
    providers: 8,
    totalRequestBudget: 12,
    retries: 1,
    maxResults: 50,
    projection: "standard",
  },
} as const;
