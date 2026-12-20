import {
  isAtsHost,
  isIndividualAtsPostingUrl,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyAtsCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { url, host, signals } = ctx;
  // 1. Recognized ATS hosts.
  if (isAtsHost(host)) {
    if (isIndividualAtsPostingUrl(url)) {
      signals.push("recognized-ats-posting-url");
      return {
        kind: "job-posting",
        confidence: "confirmed",
        accepted: true,
        signals,
        isAtsPosting: true,
        originType: "ats",
      };
    }
    return {
      kind: "career-landing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["ats-board-root-or-listing"],
      isAtsPosting: false,
      originType: "ats",
    };
  }
  return undefined;
}
