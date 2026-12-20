import {
  EXPLICIT_INACTIVE_SIGNAL,
  originTypeForHost,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyInactiveCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { host, combined } = ctx;
  // 0.5. Reject explicitly inactive/closed/filled/expired postings (including ATS URLs).
  if (EXPLICIT_INACTIVE_SIGNAL.test(combined)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["explicitly-inactive-opportunity"],
      isAtsPosting: false,
      originType: originTypeForHost(host),
    };
  }
  return undefined;
}
