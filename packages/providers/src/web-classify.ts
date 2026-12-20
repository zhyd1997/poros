import { classifyAtsCandidate } from "./web-classify-ats.js";
import { classifyBountyCandidate } from "./web-classify-bounty.js";
import { classifyJobBoardCandidate } from "./web-classify-boards.js";
import { classifyCommunityCandidate } from "./web-classify-community.js";
import { classifyGithubCandidate } from "./web-classify-github.js";
import { classifyInactiveCandidate } from "./web-classify-inactive.js";
import { classifyLookalikeCandidate } from "./web-classify-lookalike.js";
import { prepareClassifyContext } from "./web-classify-signals.js";
import type { CandidateClassification } from "./web-classify-types.js";
import { classifyGeneralWebCandidate } from "./web-classify-web.js";

/**
 * Deterministically classify a discovered web search result without an LLM.
 */
export function classifyCandidate(input: {
  url: URL;
  title: string;
  text?: string | null;
}): CandidateClassification {
  const ctx = prepareClassifyContext(input);
  return (
    classifyLookalikeCandidate(ctx) ??
    classifyInactiveCandidate(ctx) ??
    classifyAtsCandidate(ctx) ??
    classifyBountyCandidate(ctx) ??
    classifyGithubCandidate(ctx) ??
    classifyCommunityCandidate(ctx) ??
    classifyJobBoardCandidate(ctx) ??
    classifyGeneralWebCandidate(ctx) ?? {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["no-opportunity-evidence"],
      isAtsPosting: false,
      originType: "web",
    }
  );
}
