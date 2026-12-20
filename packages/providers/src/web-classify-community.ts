import {
  AGGREGATE_RECRUITMENT_TITLE,
  BOUNTY_DISCUSSION_SIGNAL,
  BOUNTY_KEYWORDS,
  COMMUNITY_HOSTS,
  COMPANY_WIDE_HIRING_ANNOUNCEMENT,
  COMPENSATION_EVIDENCE,
  EXPLICIT_UNPAID_SIGNAL,
  FREELANCE_SIGNAL,
  HIRING_SIGNAL_EN,
  HIRING_SIGNAL_ZH,
  ROLE_TITLE_SIGNAL,
  isJobSeekerOrSelfPromo,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

function isCommunityPost(ctx: ClassifyContext): boolean {
  const { url, host, path } = ctx;
  return (
    (host === "news.ycombinator.com" &&
      path === "/item" &&
      /^\d+$/.test(url.searchParams.get("id") ?? "")) ||
    (host.endsWith("reddit.com") &&
      /^\/r\/[^/]+\/comments\/[^/]+/i.test(path)) ||
    (host.endsWith("v2ex.com") && /^\/t\/\d+$/i.test(path)) ||
    (host.endsWith("eleduck.com") && /^\/posts\/[^/]+$/i.test(path))
  );
}

export function classifyCommunityCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { host, title, combined } = ctx;
  if (!COMMUNITY_HOSTS.has(host)) return undefined;
  if (AGGREGATE_RECRUITMENT_TITLE.test(title)) {
    return {
      kind: "listing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["community-aggregate-recruitment-thread"],
      isAtsPosting: false,
      originType: "community",
    };
  }
  if (isJobSeekerOrSelfPromo(title, combined)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-seeker-for-hire-post"],
      isAtsPosting: false,
      originType: "community",
    };
  }
  if (!isCommunityPost(ctx)) {
    return {
      kind: "listing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["community-index-page"],
      isAtsPosting: false,
      originType: "community",
    };
  }
  if (COMPANY_WIDE_HIRING_ANNOUNCEMENT.test(combined)) {
    return {
      kind: "listing-page",
      confidence: "inferred",
      accepted: false,
      signals: ["company-wide-hiring-announcement"],
      isAtsPosting: false,
      originType: "community",
    };
  }
  return classifyCommunityPost(ctx);
}

function classifyCommunityPost(ctx: ClassifyContext): CandidateClassification {
  const { combined, signals } = ctx;
  const hasHiring =
    HIRING_SIGNAL_EN.test(combined) || HIRING_SIGNAL_ZH.test(combined);
  const hasRole = ROLE_TITLE_SIGNAL.test(combined);
  const hasFreelance = FREELANCE_SIGNAL.test(combined);
  const hasBounty =
    BOUNTY_KEYWORDS.test(combined) &&
    COMPENSATION_EVIDENCE.test(combined) &&
    !EXPLICIT_UNPAID_SIGNAL.test(combined) &&
    !BOUNTY_DISCUSSION_SIGNAL.test(combined);

  if (hasBounty) {
    signals.push("community-bounty-post");
    return {
      kind: "bounty",
      confidence: "inferred",
      accepted: true,
      signals,
      inferredEmploymentType: "paid-open-source",
      isAtsPosting: false,
      originType: "community",
    };
  }
  if (hasFreelance && hasHiring && hasRole) {
    signals.push("community-freelance-post");
    return {
      kind: "freelance-opportunity",
      confidence: "inferred",
      accepted: true,
      signals,
      inferredEmploymentType: "freelance",
      isAtsPosting: false,
      originType: "community",
    };
  }
  if (hasHiring && hasRole) {
    signals.push("community-recruitment-post");
    return {
      kind: "recruitment-post",
      confidence: "inferred",
      accepted: true,
      signals,
      isAtsPosting: false,
      originType: "community",
    };
  }
  if (hasHiring) {
    return {
      kind: "uncertain",
      confidence: "unknown",
      accepted: false,
      signals: ["community-hiring-without-specific-role"],
      isAtsPosting: false,
      originType: "community",
    };
  }
  return {
    kind: "unrelated",
    confidence: "confirmed",
    accepted: false,
    signals: ["community-non-hiring-discussion"],
    isAtsPosting: false,
    originType: "community",
  };
}
