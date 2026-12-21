import type { FieldState } from "@workspace/core";
import { cleanText, type PorosEmploymentType } from "../http.js";
import { classifyGeneralWebCandidate } from "./classify-web.js";
import {
  BOUNTY_HOSTS,
  COMMUNITY_HOSTS,
  JOB_BOARD_HOSTS,
  isAtsHost,
  isIndividualAtsPostingUrl,
  isLookalikeAtsHost,
  originTypeForHost,
  type CandidateOriginType,
} from "./domains.js";
import {
  AGGREGATE_RECRUITMENT_TITLE,
  BOUNTY_DIRECTORY_PATH,
  BOUNTY_DISCUSSION_SIGNAL,
  BOUNTY_KEYWORDS,
  CAREER_LANDING_TITLE,
  CATEGORY_JOB_PATH_SEGMENT,
  COMPANY_WIDE_HIRING_ANNOUNCEMENT,
  COMPENSATION_EVIDENCE,
  EXPLICIT_INACTIVE_SIGNAL,
  EXPLICIT_UNPAID_SIGNAL,
  FREELANCE_SIGNAL,
  LISTING_AGGREGATION_TITLE,
  PAID_OSS_KEYWORDS,
  ROLE_TITLE_SIGNAL,
  hasHiringSignal,
  isJobSeekerOrSelfPromo,
} from "./signals.js";

export type CandidateKind =
  | "job-posting"
  | "recruitment-post"
  | "freelance-opportunity"
  | "paid-open-source"
  | "bounty"
  | "listing-page"
  | "career-landing-page"
  | "unrelated"
  | "uncertain";

export interface CandidateClassification {
  kind: CandidateKind;
  confidence: FieldState;
  accepted: boolean;
  signals: string[];
  inferredEmploymentType?: PorosEmploymentType;
  isAtsPosting: boolean;
  originType: CandidateOriginType;
}

export interface CandidateContext {
  url: URL;
  host: string;
  path: string;
  title: string;
  combined: string;
}

function makeResult(
  kind: CandidateKind,
  originType: CandidateOriginType,
  signal: string,
  options: {
    confidence?: FieldState;
    accepted?: boolean;
    inferredEmploymentType?: PorosEmploymentType;
    isAtsPosting?: boolean;
  } = {},
): CandidateClassification {
  return {
    kind,
    confidence: options.confidence ?? "confirmed",
    accepted: options.accepted ?? false,
    signals: [signal],
    ...(options.inferredEmploymentType
      ? { inferredEmploymentType: options.inferredEmploymentType }
      : {}),
    isAtsPosting: options.isAtsPosting ?? false,
    originType,
  };
}

function classifyAtsCandidate(ctx: CandidateContext): CandidateClassification {
  if (isIndividualAtsPostingUrl(ctx.url)) {
    return makeResult("job-posting", "ats", "recognized-ats-posting-url", {
      accepted: true,
      isAtsPosting: true,
    });
  }
  return makeResult("career-landing-page", "ats", "ats-board-root-or-listing");
}

function classifyBountyHostCandidate(
  ctx: CandidateContext,
): CandidateClassification {
  const isListing =
    BOUNTY_DIRECTORY_PATH.test(ctx.path) ||
    AGGREGATE_RECRUITMENT_TITLE.test(ctx.title) ||
    LISTING_AGGREGATION_TITLE.test(ctx.title);
  if (isListing) {
    return makeResult(
      "listing-page",
      "open-source",
      "bounty-directory-or-listing",
    );
  }
  if (
    EXPLICIT_UNPAID_SIGNAL.test(ctx.combined) ||
    BOUNTY_DISCUSSION_SIGNAL.test(ctx.combined)
  ) {
    return makeResult(
      "unrelated",
      "open-source",
      "bounty-unpaid-or-discussion",
    );
  }
  const isDetailPath =
    ctx.path !== "/" && ctx.path.split("/").filter(Boolean).length >= 2;
  if (isDetailPath && COMPENSATION_EVIDENCE.test(ctx.combined)) {
    return makeResult(
      "bounty",
      "open-source",
      "bounty-platform-posting-with-compensation",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
      },
    );
  }
  return isDetailPath
    ? makeResult("uncertain", "open-source", "bounty-uncertain-compensation", {
        confidence: "unknown",
      })
    : makeResult("listing-page", "open-source", "bounty-directory-or-listing");
}

function classifyGithubCandidate(
  ctx: CandidateContext,
): CandidateClassification {
  const isIssue = /^\/[\w.-]+\/[\w.-]+\/(?:issues|discussions)\/\d+$/i.test(
    ctx.path,
  );
  if (!isIssue) {
    return makeResult("unrelated", "open-source", "github-non-issue-page");
  }
  if (
    EXPLICIT_UNPAID_SIGNAL.test(ctx.combined) ||
    BOUNTY_DISCUSSION_SIGNAL.test(ctx.combined) ||
    AGGREGATE_RECRUITMENT_TITLE.test(ctx.title)
  ) {
    return makeResult(
      "unrelated",
      "open-source",
      "github-unpaid-or-bounty-discussion",
    );
  }
  const hasComp = COMPENSATION_EVIDENCE.test(ctx.combined);
  const hasBounty = BOUNTY_KEYWORDS.test(ctx.combined);
  const hasPaidOss = PAID_OSS_KEYWORDS.test(ctx.combined);
  if (hasBounty && hasComp) {
    return makeResult(
      "bounty",
      "open-source",
      "github-bounty-with-compensation",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
      },
    );
  }
  if (hasPaidOss && hasComp) {
    return makeResult(
      "paid-open-source",
      "open-source",
      "github-paid-open-source-with-compensation",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
      },
    );
  }
  if (hasBounty || hasPaidOss) {
    return makeResult(
      "uncertain",
      "open-source",
      "bounty-uncertain-compensation",
      { confidence: "unknown" },
    );
  }
  if (
    !isJobSeekerOrSelfPromo(ctx.title, ctx.combined) &&
    hasHiringSignal(ctx.combined) &&
    ROLE_TITLE_SIGNAL.test(ctx.combined) &&
    hasComp
  ) {
    return makeResult(
      "recruitment-post",
      "community",
      "github-hiring-discussion",
      {
        confidence: "inferred",
        accepted: true,
      },
    );
  }
  return makeResult(
    "unrelated",
    "open-source",
    "github-issue-without-compensation-evidence",
  );
}

const COMMUNITY_POST_RULES: readonly [
  (host: string) => boolean,
  (url: URL, path: string) => boolean,
][] = [
  [
    (h) => h === "news.ycombinator.com",
    (url, path) =>
      path === "/item" && /^\d+$/.test(url.searchParams.get("id") ?? ""),
  ],
  [
    (h) => h.endsWith("reddit.com"),
    (_u, path) => /^\/r\/[^/]+\/comments\/[^/]+/i.test(path),
  ],
  [(h) => h.endsWith("v2ex.com"), (_u, path) => /^\/t\/\d+$/i.test(path)],
  [
    (h) => h.endsWith("eleduck.com"),
    (_u, path) => /^\/posts\/[^/]+$/i.test(path),
  ],
];

function classifyCommunityPostBody(combined: string): CandidateClassification {
  const hasHiring = hasHiringSignal(combined);
  const hasRole = ROLE_TITLE_SIGNAL.test(combined);
  const hasBounty =
    BOUNTY_KEYWORDS.test(combined) &&
    COMPENSATION_EVIDENCE.test(combined) &&
    !EXPLICIT_UNPAID_SIGNAL.test(combined) &&
    !BOUNTY_DISCUSSION_SIGNAL.test(combined);
  if (hasBounty) {
    return makeResult("bounty", "community", "community-bounty-post", {
      confidence: "inferred",
      accepted: true,
      inferredEmploymentType: "paid-open-source",
    });
  }
  if (FREELANCE_SIGNAL.test(combined) && hasHiring && hasRole) {
    return makeResult(
      "freelance-opportunity",
      "community",
      "community-freelance-post",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "freelance",
      },
    );
  }
  if (hasHiring && hasRole) {
    return makeResult(
      "recruitment-post",
      "community",
      "community-recruitment-post",
      { confidence: "inferred", accepted: true },
    );
  }
  if (hasHiring) {
    return makeResult(
      "uncertain",
      "community",
      "community-hiring-without-specific-role",
      { confidence: "unknown" },
    );
  }
  return makeResult(
    "unrelated",
    "community",
    "community-non-hiring-discussion",
  );
}

function classifyCommunityCandidate(
  ctx: CandidateContext,
): CandidateClassification {
  if (AGGREGATE_RECRUITMENT_TITLE.test(ctx.title)) {
    return makeResult(
      "listing-page",
      "community",
      "community-aggregate-recruitment-thread",
    );
  }
  if (isJobSeekerOrSelfPromo(ctx.title, ctx.combined)) {
    return makeResult("unrelated", "community", "job-seeker-for-hire-post");
  }
  const postRule = COMMUNITY_POST_RULES.find(([matches]) => matches(ctx.host));
  if (!postRule || !postRule[1](ctx.url, ctx.path)) {
    return makeResult("listing-page", "community", "community-index-page");
  }
  if (COMPANY_WIDE_HIRING_ANNOUNCEMENT.test(ctx.combined)) {
    return makeResult(
      "listing-page",
      "community",
      "company-wide-hiring-announcement",
      { confidence: "inferred" },
    );
  }
  return classifyCommunityPostBody(ctx.combined);
}

const JOB_BOARD_POSTING_RULES: readonly [string, (path: string) => boolean][] =
  [
    ["wellfound.com", (p) => /^\/jobs\/\d+/i.test(p)],
    ["workatastartup.com", (p) => /^\/jobs\/\d+/i.test(p)],
    ["ycombinator.com", (p) => /^\/companies\/[^/]+\/jobs\/[^/]+$/i.test(p)],
    [
      "remoteok.com",
      (p) => /^\/remote-jobs\/[^/]+$/i.test(p) && !/-jobs$/i.test(p),
    ],
    ["weworkremotely.com", (p) => /^\/remote-jobs\/[^/]+$/i.test(p)],
    ["himalayas.app", (p) => /^\/companies\/[^/]+\/jobs\/[^/]+$/i.test(p)],
    ["remotive.com", (p) => /^\/remote-jobs\/[^/]+\/[^/]+$/i.test(p)],
  ];

function classifyJobBoardCandidate(
  ctx: CandidateContext,
): CandidateClassification {
  const isCategory = CATEGORY_JOB_PATH_SEGMENT.test(ctx.path);
  const rule = JOB_BOARD_POSTING_RULES.find(([suffix]) =>
    ctx.host.endsWith(suffix),
  );
  const isPosting = !isCategory && Boolean(rule?.[1](ctx.path));
  const isBadTitle =
    LISTING_AGGREGATION_TITLE.test(ctx.title) ||
    AGGREGATE_RECRUITMENT_TITLE.test(ctx.title) ||
    CAREER_LANDING_TITLE.test(ctx.title);
  if (isPosting && !isBadTitle) {
    return makeResult("job-posting", "job-board", "job-board-posting-url", {
      accepted: true,
    });
  }
  return makeResult(
    "listing-page",
    "job-board",
    "job-board-listing-or-directory",
  );
}

/**
 * Deterministically classify a discovered web search result without an LLM.
 */
export function classifyCandidate(input: {
  url: URL;
  title: string;
  text?: string | null;
}): CandidateClassification {
  const host = input.url.hostname.toLowerCase();
  const title = cleanText(input.title);
  const text = cleanText(input.text ?? "");
  const ctx: CandidateContext = {
    url: input.url,
    host,
    path: input.url.pathname.replace(/\/+$/, "") || "/",
    title,
    combined: [title, text].filter(Boolean).join(" "),
  };

  if (isLookalikeAtsHost(host)) {
    return makeResult("unrelated", "web", "lookalike-ats-host");
  }
  if (EXPLICIT_INACTIVE_SIGNAL.test(ctx.combined)) {
    return makeResult(
      "unrelated",
      originTypeForHost(host),
      "explicitly-inactive-opportunity",
    );
  }
  if (isAtsHost(host)) return classifyAtsCandidate(ctx);
  if (BOUNTY_HOSTS.has(host)) return classifyBountyHostCandidate(ctx);
  if (host === "github.com" || host === "www.github.com") {
    return classifyGithubCandidate(ctx);
  }
  if (COMMUNITY_HOSTS.has(host)) return classifyCommunityCandidate(ctx);
  if (JOB_BOARD_HOSTS.has(host)) return classifyJobBoardCandidate(ctx);
  return classifyGeneralWebCandidate(ctx);
}
