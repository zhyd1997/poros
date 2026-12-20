import {
  AGGREGATE_RECRUITMENT_TITLE,
  BOUNTY_DISCUSSION_SIGNAL,
  BOUNTY_KEYWORDS,
  COMPENSATION_EVIDENCE,
  EXPLICIT_UNPAID_SIGNAL,
  HIRING_SIGNAL_EN,
  HIRING_SIGNAL_ZH,
  PAID_OSS_KEYWORDS,
  ROLE_TITLE_SIGNAL,
  isJobSeekerOrSelfPromo,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyGithubCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { host, path, title, combined } = ctx;
  if (host !== "github.com" && host !== "www.github.com") return undefined;
  const isIssueOrDiscussion =
    /^\/[\w.-]+\/[\w.-]+\/(?:issues|discussions)\/\d+$/i.test(path);
  if (!isIssueOrDiscussion) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["github-non-issue-page"],
      isAtsPosting: false,
      originType: "open-source",
    };
  }
  if (
    EXPLICIT_UNPAID_SIGNAL.test(combined) ||
    BOUNTY_DISCUSSION_SIGNAL.test(combined) ||
    AGGREGATE_RECRUITMENT_TITLE.test(title)
  ) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["github-unpaid-or-bounty-discussion"],
      isAtsPosting: false,
      originType: "open-source",
    };
  }
  return classifyGithubIssue(ctx);
}

function classifyGithubIssue(ctx: ClassifyContext): CandidateClassification {
  const { title, combined, signals } = ctx;
  const hasComp = COMPENSATION_EVIDENCE.test(combined);
  const hasBounty = BOUNTY_KEYWORDS.test(combined);
  const hasPaidOss = PAID_OSS_KEYWORDS.test(combined);
  if (hasBounty && hasComp) {
    signals.push("github-bounty-with-compensation");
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
  if (hasPaidOss && hasComp) {
    signals.push("github-paid-open-source-with-compensation");
    return {
      kind: "paid-open-source",
      confidence: "inferred",
      accepted: true,
      signals,
      inferredEmploymentType: "paid-open-source",
      isAtsPosting: false,
      originType: "open-source",
    };
  }
  if (hasBounty || hasPaidOss) {
    return {
      kind: "uncertain",
      confidence: "unknown",
      accepted: false,
      signals: ["bounty-uncertain-compensation"],
      isAtsPosting: false,
      originType: "open-source",
    };
  }
  if (
    !isJobSeekerOrSelfPromo(title, combined) &&
    (HIRING_SIGNAL_EN.test(combined) || HIRING_SIGNAL_ZH.test(combined)) &&
    ROLE_TITLE_SIGNAL.test(combined) &&
    hasComp
  ) {
    signals.push("github-hiring-discussion");
    return {
      kind: "recruitment-post",
      confidence: "inferred",
      accepted: true,
      signals,
      isAtsPosting: false,
      originType: "community",
    };
  }
  return {
    kind: "unrelated",
    confidence: "confirmed",
    accepted: false,
    signals: ["github-issue-without-compensation-evidence"],
    isAtsPosting: false,
    originType: "open-source",
  };
}
