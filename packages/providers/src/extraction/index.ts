import type { JobOpportunity } from "@workspace/core";
import { extractEmploymentTypes } from "./employment.js";
import { extractGeography } from "./geography.js";
import { extractRemoteEligibility } from "./remote.js";
import { extractSalary } from "./salary.js";
import { extractSeniority } from "./seniority.js";
import {
  createExtractionContext,
  type ExtractionInput,
  type ExtractionOptions,
  type SkillDictionaryEntry,
} from "./shared.js";
import { DEFAULT_SKILL_DICTIONARY, extractSkills } from "./skills.js";
import {
  extractVisiblePublicationDate,
  extractVisiblePublicationSignal,
  type VisiblePublicationSignal,
} from "./temporal.js";
import { extractTimezoneAndOverlap } from "./timezone.js";
import { extractVisaSponsorship } from "./visa.js";

export {
  DEFAULT_SKILL_DICTIONARY,
  extractEmploymentTypes,
  extractGeography,
  extractRemoteEligibility,
  extractSalary,
  extractSeniority,
  extractSkills,
  extractTimezoneAndOverlap,
  extractVisiblePublicationDate,
  extractVisiblePublicationSignal,
  extractVisaSponsorship,
  type ExtractionInput,
  type ExtractionOptions,
  type SkillDictionaryEntry,
  type VisiblePublicationSignal,
};

/**
 * Conservatively extract inferred signals from untrusted title, location, and
 * body text. Never overwrites confirmed upstream values, never turns unknowns
 * into negative values, handles negations and contradictions safely, and
 * preserves verbatim evidence.
 */
export function enrichOpportunityFromText(
  job: JobOpportunity,
  input: ExtractionInput,
  options?: ExtractionOptions,
): void {
  const ctx = createExtractionContext(job, input);
  if (!ctx.combined) return;

  extractRemoteEligibility(job, ctx);
  extractGeography(job, ctx);
  extractEmploymentTypes(job, ctx);
  extractVisaSponsorship(job, ctx);
  extractSeniority(job, ctx);
  extractSkills(job, ctx, options);
  extractTimezoneAndOverlap(job, ctx);
  extractSalary(job, ctx);
  extractVisiblePublicationDate(job, ctx);
}
