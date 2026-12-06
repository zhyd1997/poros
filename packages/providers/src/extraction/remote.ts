import type { JobOpportunity } from "@workspace/core";
import { setFieldState } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

// Strip non-eligibility mentions of "remote" (e.g. managing or collaborating with remote teams)
// so they are never misclassified as remote work eligibility for this role.
const NON_ELIGIBILITY_REMOTE_MENTIONS =
  /\b(?:experience\s+(?:managing|leading|working\s+with)|manage(?:d|s|ment\s+of)?|lead(?:ing)?|collaborat(?:e|ing)\s+with|support(?:ing)?)\s+(?:distributed\s+or\s+|global\s+)?remote\s+(?:teams?|engineers?|developers?|staff|employees?|workforce)\b/gi;

const NEGATED_REMOTE =
  /\b(?:not\s+(?:a\s+)?(?:100%\s*|fully\s+)?remote(?:\s+(?:role|position|opportunity|eligible))?|no\s+longer\s+remote|not\s+eligible\s+for\s+remote|cannot\s+be\s+performed\s+remotely|this\s+(?:role|position)\s+is\s+not\s+(?:fully\s+)?remote)\b|(?:不支持远程|非远程|不接受远程|不能远程)/i;

const EXPLICIT_ONSITE =
  /\b(?:on[- ]?site\s+only|in[- ]?office\s+only|100%\s+on[- ]?site|must\s+work\s+on[- ]?site|strictly\s+on[- ]?site)\b|(?:仅限坐班|必须坐班|纯线下办公)/i;

const EXPLICIT_REMOTE =
  /\b(?:100%\s*remote|fully\s+remote|remote[- ]first|work\s+from\s+(?:home|anywhere)|remote\s+(?:position|role|opportunity|only))\b|(?:全远程|纯远程|完全远程|远程办公|支持远程|居家办公)/i;

const LOCATION_REMOTE = /(?:^|[\s,/(|·•-])remote(?=$|[\s,/)|·•-])|远程/i;

/**
 * Conservatively infer remote eligibility with negation and context awareness.
 * Never infers false from a city name alone, never treats "managing remote teams"
 * as remote eligibility, and leaves contradictory statements unknown (`null`).
 */
export function extractRemoteEligibility(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (job.remoteEligible !== null) return;

  const sanitized = ctx.combined.replace(NON_ELIGIBILITY_REMOTE_MENTIONS, " ");
  const negatedMatch = NEGATED_REMOTE.exec(sanitized);
  const onsiteMatch = EXPLICIT_ONSITE.exec(sanitized);

  // Strip negated clauses before checking for positive remote patterns so
  // "This role is not fully remote" does not also trigger EXPLICIT_REMOTE.
  const withoutNegation = sanitized.replace(
    new RegExp(NEGATED_REMOTE.source, "gi"),
    " ",
  );
  const remoteMatch =
    EXPLICIT_REMOTE.exec(withoutNegation) ??
    (ctx.locationText ? LOCATION_REMOTE.exec(ctx.locationText) : null);

  const negativeMatch = negatedMatch ?? onsiteMatch;

  if (remoteMatch && !negativeMatch) {
    job.remoteEligible = true;
    setFieldState(job, "remoteEligible", "inferred");
    addInferredEvidence(
      job,
      "remoteEligible",
      ctx.locationText && LOCATION_REMOTE.test(ctx.locationText)
        ? ctx.locationText
        : remoteMatch[0],
    );
  } else if (negativeMatch && !remoteMatch) {
    job.remoteEligible = false;
    setFieldState(job, "remoteEligible", "inferred");
    addInferredEvidence(job, "remoteEligible", negativeMatch[0]);
  }
}
