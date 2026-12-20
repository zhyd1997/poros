import type { JobOpportunity } from "../result.js";
import { deriveRelativeTemporalWindow } from "./relative.js";
import type { PublicationWindow } from "./schema.js";
import { parseTimeZoneOffsetMinutes } from "./timezone.js";

/** Collect derived relative publication windows from every source on a record. */
export function collectRelativePublicationWindows(
  job: JobOpportunity,
  referenceMs: number,
): PublicationWindow[] {
  const derivedWindows: PublicationWindow[] = [];
  for (const source of job.sources) {
    const tzEvidence = source.evidence.find(
      (e) => e.field === "source_timezone",
    )?.excerpt;
    const tzOffset = parseTimeZoneOffsetMinutes(tzEvidence);
    for (const ev of source.evidence) {
      if (ev.field !== "relative_posted_at") continue;
      const derived = deriveRelativeTemporalWindow(
        ev.excerpt,
        referenceMs,
        tzOffset !== null ? { timeZoneOffset: tzOffset } : undefined,
      );
      if (derived.precision !== "unknown") derivedWindows.push(derived);
    }
  }
  return derivedWindows;
}
