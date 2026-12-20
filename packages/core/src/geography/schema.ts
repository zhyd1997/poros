import { z } from "zod";
import { text } from "../request.js";

export const geoEligibilitySchema = z.strictObject({
  worldwide: z.boolean().default(false),
  allowedCountries: z.array(text.max(64)).max(50).default([]),
  allowedRegions: z.array(text.max(64)).max(25).default([]),
  excludedCountries: z.array(text.max(64)).max(50).default([]),
  exclusionsConfirmed: z.boolean().optional(),
  originalWording: z.array(text.max(200)).max(20).default([]),
});
export type GeoEligibility = z.infer<typeof geoEligibilitySchema>;

export function hasMeaningfulGeoEligibility(
  geo: GeoEligibility | undefined,
): boolean {
  return (
    geo !== undefined &&
    (geo.worldwide ||
      geo.allowedCountries.length > 0 ||
      geo.allowedRegions.length > 0 ||
      geo.excludedCountries.length > 0 ||
      geo.exclusionsConfirmed === true)
  );
}
