import { isCareerHost, type CandidateOriginType } from "./domains.js";
import {
  AGGREGATE_RECRUITMENT_TITLE,
  BOUNTY_KEYWORDS,
  CAREER_LANDING_TITLE,
  CATEGORY_JOB_PATH_SEGMENT,
  COMPANY_WIDE_HIRING_ANNOUNCEMENT,
  COMPENSATION_EVIDENCE,
  EXPLICIT_UNPAID_SIGNAL,
  BOUNTY_DISCUSSION_SIGNAL,
  FREELANCE_SIGNAL,
  FUNCTIONAL_JOB_ID_PARAMS,
  LISTING_AGGREGATION_TITLE,
  PAID_OSS_KEYWORDS,
  ROLE_TITLE_SIGNAL,
  UNRELATED_ARTICLE_TITLE,
  hasHiringSignal,
  isJobSeekerOrSelfPromo,
} from "./signals.js";
import type {
  CandidateClassification,
  CandidateContext,
  CandidateKind,
} from "./classify.js";
import type { FieldState } from "@workspace/core";
import type { PorosEmploymentType } from "../http.js";

function makeWebResult(
  kind: CandidateKind,
  originType: CandidateOriginType,
  signal: string,
  options: {
    confidence?: FieldState;
    accepted?: boolean;
    inferredEmploymentType?: PorosEmploymentType;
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
    isAtsPosting: false,
    originType,
  };
}

function classifyWebExclusions(
  ctx: CandidateContext,
  hasJobIdParam: boolean,
): CandidateClassification | null {
  if (UNRELATED_ARTICLE_TITLE.test(ctx.title)) {
    return makeWebResult("unrelated", "web", "career-advice-or-blog-article");
  }
  if (isJobSeekerOrSelfPromo(ctx.title, ctx.combined)) {
    return makeWebResult("unrelated", "web", "job-seeker-or-self-promotion");
  }
  const isListingPath =
    !hasJobIdParam &&
    (/^\/(?:search|list|all|categories?|tags?|remote-[a-z-]+-jobs|bounties)$/i.test(
      ctx.path,
    ) ||
      CATEGORY_JOB_PATH_SEGMENT.test(ctx.path));
  const isListingTitle =
    AGGREGATE_RECRUITMENT_TITLE.test(ctx.title) ||
    LISTING_AGGREGATION_TITLE.test(ctx.title);
  if (isListingTitle || isListingPath) {
    return makeWebResult(
      "listing-page",
      "web",
      "job-listing-or-aggregation-page",
    );
  }
  const isCareerLandingPath =
    !hasJobIdParam &&
    (ctx.path === "/" ||
      /^\/(?:careers?|jobs?|openings?|positions?|vacancies|join(?:-us)?|work-with-us|hiring|team|about)$/i.test(
        ctx.path,
      ));
  if (
    CAREER_LANDING_TITLE.test(ctx.title) ||
    (isCareerLandingPath && !hasHiringSignal(ctx.title))
  ) {
    return makeWebResult(
      "career-landing-page",
      "career-site",
      "career-landing-page",
    );
  }
  if (COMPANY_WIDE_HIRING_ANNOUNCEMENT.test(ctx.combined)) {
    return makeWebResult(
      "career-landing-page",
      "career-site",
      "company-wide-hiring-announcement",
      { confidence: "inferred" },
    );
  }
  return null;
}

function classifyWebPaidOss(
  combined: string,
  hasComp: boolean,
): CandidateClassification | null {
  if (
    EXPLICIT_UNPAID_SIGNAL.test(combined) ||
    BOUNTY_DISCUSSION_SIGNAL.test(combined) ||
    !hasComp
  ) {
    return null;
  }
  if (BOUNTY_KEYWORDS.test(combined)) {
    return makeWebResult(
      "bounty",
      "open-source",
      "web-bounty-with-compensation",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
      },
    );
  }
  if (PAID_OSS_KEYWORDS.test(combined)) {
    return makeWebResult(
      "paid-open-source",
      "open-source",
      "web-paid-open-source-with-compensation",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
      },
    );
  }
  return null;
}

function isIndividualCareerPostingPath(path: string): boolean {
  return (
    /\/(?:jobs?|careers?|positions?|postings?|openings?|requisitions?|vacancies|listing|roles?)\/[^/]+$/i.test(
      path,
    ) &&
    !/\/(?:apply|search|list|all|openings|jobs|careers|index)$/i.test(path) &&
    !CATEGORY_JOB_PATH_SEGMENT.test(path)
  );
}

function classifyWebPostingMatch(
  combined: string,
  hasRole: boolean,
  hasHiring: boolean,
  hasComp: boolean,
): CandidateClassification {
  if (FREELANCE_SIGNAL.test(combined) && hasRole && hasHiring) {
    return makeWebResult(
      "freelance-opportunity",
      "web",
      "web-freelance-opportunity",
      {
        confidence: "inferred",
        accepted: true,
        inferredEmploymentType: "freelance",
      },
    );
  }
  if (hasHiring && hasRole) {
    return makeWebResult("recruitment-post", "web", "web-recruitment-post", {
      confidence: "inferred",
      accepted: true,
    });
  }
  if ((hasRole && hasComp) || hasHiring) {
    return makeWebResult("uncertain", "web", "weak-opportunity-signal", {
      confidence: "unknown",
    });
  }
  return makeWebResult("unrelated", "web", "no-opportunity-evidence");
}

export function classifyGeneralWebCandidate(
  ctx: CandidateContext,
): CandidateClassification {
  const hasJobIdParam = FUNCTIONAL_JOB_ID_PARAMS.some((k) =>
    Boolean(ctx.url.searchParams.get(k)),
  );
  const excluded = classifyWebExclusions(ctx, hasJobIdParam);
  if (excluded) return excluded;

  const hasRole = ROLE_TITLE_SIGNAL.test(ctx.combined);
  const hasHiring = hasHiringSignal(ctx.combined);
  const hasComp = COMPENSATION_EVIDENCE.test(ctx.combined);
  const paidOss = classifyWebPaidOss(ctx.combined, hasComp);
  if (paidOss) return paidOss;

  const isCareerPage =
    (isCareerHost(ctx.host) && ctx.path !== "/") ||
    isIndividualCareerPostingPath(ctx.path) ||
    hasJobIdParam;
  if (isCareerPage) {
    return hasRole || hasHiring
      ? makeWebResult("job-posting", "career-site", "career-site-posting-url", {
          confidence: "inferred",
          accepted: true,
        })
      : makeWebResult(
          "uncertain",
          "career-site",
          "career-url-weak-role-signal",
          {
            confidence: "unknown",
          },
        );
  }
  return classifyWebPostingMatch(ctx.combined, hasRole, hasHiring, hasComp);
}
