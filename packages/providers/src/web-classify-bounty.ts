import {
  AGGREGATE_RECRUITMENT_TITLE,
  BOUNTY_DIRECTORY_PATH,
  BOUNTY_DISCUSSION_SIGNAL,
  BOUNTY_HOSTS,
  COMPENSATION_EVIDENCE,
  EXPLICIT_UNPAID_SIGNAL,
  LISTING_AGGREGATION_TITLE,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyBountyCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { host, path, title, combined, signals } = ctx;
  // 2. Dedicated bounty platforms.
  if (BOUNTY_HOSTS.has(host)) {
    if (
      BOUNTY_DIRECTORY_PATH.test(path) ||
      AGGREGATE_RECRUITMENT_TITLE.test(title) ||
      LISTING_AGGREGATION_TITLE.test(title)
    ) {
      return {
        kind: "listing-page",
        confidence: "confirmed",
        accepted: false,
        signals: ["bounty-directory-or-listing"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    if (
      EXPLICIT_UNPAID_SIGNAL.test(combined) ||
      BOUNTY_DISCUSSION_SIGNAL.test(combined)
    ) {
      return {
        kind: "unrelated",
        confidence: "confirmed",
        accepted: false,
        signals: ["bounty-unpaid-or-discussion"],
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    const isDetailPath =
      path !== "/" && path.split("/").filter(Boolean).length >= 2;
    if (isDetailPath && COMPENSATION_EVIDENCE.test(combined)) {
      signals.push("bounty-platform-posting-with-compensation");
      return {
        kind: "bounty",
        confidence: "inferred",
        accepted: true,
        signals,
        inferredEmploymentType: "paid-open-source",
        isAtsPosting: false,
        originType: "open-source",
      };
    }
    return {
      kind: isDetailPath ? "uncertain" : "listing-page",
      confidence: isDetailPath ? "unknown" : "confirmed",
      accepted: false,
      signals: [
        isDetailPath
          ? "bounty-uncertain-compensation"
          : "bounty-directory-or-listing",
      ],
      isAtsPosting: false,
      originType: "open-source",
    };
  }
  return undefined;
}
