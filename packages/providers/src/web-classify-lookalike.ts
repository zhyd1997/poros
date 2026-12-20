import { isLookalikeAtsHost } from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyLookalikeCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { host } = ctx;

  // 0. Reject spoofed/lookalike ATS domains immediately.
  if (isLookalikeAtsHost(host)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["lookalike-ats-host"],
      isAtsPosting: false,
      originType: "web",
    };
  }
  return undefined;
}
