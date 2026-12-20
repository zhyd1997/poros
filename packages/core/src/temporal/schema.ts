import { z } from "zod";
import { text, timestamp } from "../request.js";

export const temporalPrecisionSchema = z.enum([
  "exact",
  "date-only",
  "relative",
  "approximate",
  "unknown",
]);
export type TemporalPrecision = z.infer<typeof temporalPrecisionSchema>;

export const publicationWindowSchema = z
  .strictObject({
    precision: temporalPrecisionSchema,
    earliest: timestamp.nullable(),
    latest: timestamp.nullable(),
    originalText: text.max(128).optional(),
  })
  .refine(
    ({ earliest, latest }) =>
      !earliest || !latest || Date.parse(earliest) <= Date.parse(latest),
    "Temporal window must be ordered",
  );
export type PublicationWindow = z.infer<typeof publicationWindowSchema>;

export const temporalStatusSchema = z.enum([
  "verified-in-window",
  "inferred-in-window",
  "possibly-in-window",
  "verified-outside-window",
  "inferred-outside-window",
  "unknown",
  "conflicting",
]);
export type TemporalStatus = z.infer<typeof temporalStatusSchema>;
