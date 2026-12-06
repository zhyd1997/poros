import type { JobOpportunity } from "@workspace/core";
import { setFieldState } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

const VISA_NEGATIVE =
  /\b(?:no\s+(?:work\s+)?visa\s+sponsorship|do(?:es)?\s+not\s+(?:offer|provide|support)\s+(?:work\s+)?visa\s+sponsorship|don't\s+(?:offer|provide|support)\s+(?:work\s+)?visa\s+sponsorship|unable\s+to\s+sponsor|cannot\s+sponsor|can't\s+sponsor|not\s+(?:able\s+to\s+)?sponsor\s+(?:work\s+)?visas?|visa\s+sponsorship\s+is\s+not\s+(?:available|offered|provided)|without\s+(?:requiring\s+)?(?:future\s+)?(?:visa\s+)?sponsorship)\b|(?:不提供签证担保|无法提供签证|不支持签证担保)/i;

const VISA_POSITIVE =
  /\b(?:visa\s+sponsorship\s+(?:is\s+)?(?:available|provided|offered)|we\s+(?:offer|provide)\s+(?:work\s+)?visa\s+sponsorship|h-?1b\s+sponsorship\s+(?:is\s+)?(?:available|provided|offered)|sponsorship\s+(?:is\s+)?available\s+for\s+(?:this\s+)?(?:role|position))\b|(?:提供签证担保|支持签证担保|提供工签)/i;

/**
 * Negation-aware visa sponsorship extractor. Strips negative clauses before
 * checking positive patterns so "We do not offer visa sponsorship" is never
 * misclassified as positive sponsorship, and leaves contradictions unknown.
 */
export function extractVisaSponsorship(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (job.visaSponsorship !== null) return;

  const neg = VISA_NEGATIVE.exec(ctx.combined);
  const withoutNeg = ctx.combined.replace(
    new RegExp(VISA_NEGATIVE.source, "gi"),
    " ",
  );
  const pos = VISA_POSITIVE.exec(withoutNeg);

  if (pos && !neg) {
    job.visaSponsorship = true;
    setFieldState(job, "visaSponsorship", "inferred");
    addInferredEvidence(job, "visaSponsorship", pos[0]);
  } else if (neg && !pos) {
    job.visaSponsorship = false;
    setFieldState(job, "visaSponsorship", "inferred");
    addInferredEvidence(job, "visaSponsorship", neg[0]);
  }
}
