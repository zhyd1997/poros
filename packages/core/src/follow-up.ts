import { z } from "zod";
import { jobOpportunitySchema, listingAvailabilitySchema } from "./result.js";
import { employmentType, timestamp } from "./request.js";

const url = z.url({ protocol: /^https$/ }).max(1024);
export const followUpSchema = z.strictObject({
  kind: z.enum(["enrichment", "discovery"]),
  urls: z.array(url).min(1).max(5),
});
export type FollowUp = z.infer<typeof followUpSchema>;
export interface FollowUpPolicy {
  maxCandidates: number;
  maxRequests: number;
  timeoutMs: number;
  accepts: (url: string) => boolean;
}

const value = z
  .string()
  .trim()
  .min(1)
  .max(160)
  .regex(/^[^\p{Cc}]+$/u);
const list = z.array(value).max(25).nullable();
// A partial observation is never a new opportunity or independent corroboration.
export const inferredFieldsSchema = z.strictObject({
  company: value.nullable(),
  locations: list,
  remoteEligible: z.boolean().nullable(),
  geoRestrictions: list,
  visaSponsorship: z.boolean().nullable(),
  employmentTypes: z.array(employmentType).max(8).nullable(),
  seniority: value.nullable(),
  requiredSkills: list,
  salary: jobOpportunitySchema.shape.salary,
  timezones: list,
  workingHourOverlap: list,
  publishedAt: z.union([z.iso.date(), timestamp]).nullable(),
  applicationUrl: url.nullable(),
  listingAvailability: listingAvailabilitySchema.nullable(),
});
export const observationsSchema = z
  .array(
    z.strictObject({
      url,
      fields: inferredFieldsSchema.partial(),
    }),
  )
  .max(5);
export type Observation = z.infer<typeof observationsSchema>[number];
