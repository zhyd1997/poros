import type { JobOpportunity } from "../result.js";

/**
 * Remote eligibility is an independent boolean claim.
 * Worldwide or unrestricted geographic text does not imply remote work.
 */
export function remoteEligibilityMatches(
  job: Pick<JobOpportunity, "remoteEligible">,
  wanted: boolean,
): boolean {
  return wanted === job.remoteEligible;
}
