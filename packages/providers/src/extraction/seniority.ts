import type { JobOpportunity } from "@workspace/core";
import { setFieldState } from "../http.js";
import { addInferredEvidence, type ExtractionContext } from "./shared.js";

const SENIORITY_PATTERNS: readonly [RegExp, string][] = [
  [/\b(?:principal|distinguished)\b|首席/i, "principal"],
  [/\bstaff\b|专家/i, "staff"],
  [/\b(?:director|vp|vice\s+president|chief|cto|ceo|cpo)\b|总监/i, "executive"],
  [/\b(?:engineering\s+manager|manager)\b|经理/i, "manager"],
  [/\b(?:tech\s+lead|team\s+lead|lead)\b|(?:技术负责人|主管)/i, "lead"],
  [/\b(?:senior|sr\.?)\b|(?:高级|资深)/i, "senior"],
  [/\b(?:mid[- ]?level|intermediate)\b|中级/i, "mid"],
  [
    /\b(?:junior|jr\.?|entry[- ]?level|associate|new\s+grad)\b|(?:初级|应届)/i,
    "entry",
  ],
  [/\b(?:intern|internship)\b|实习/i, "intern"],
];

/**
 * Extract seniority strictly from the job title to avoid false positives in
 * team or reporting-line descriptions.
 */
export function extractSeniority(
  job: JobOpportunity,
  ctx: ExtractionContext,
): void {
  if (job.seniority !== null || !ctx.title) return;
  for (const [pattern, level] of SENIORITY_PATTERNS) {
    const match = pattern.exec(ctx.title);
    if (match) {
      job.seniority = level;
      setFieldState(job, "seniority", "inferred");
      addInferredEvidence(job, "seniority", match[0]);
      break;
    }
  }
}
