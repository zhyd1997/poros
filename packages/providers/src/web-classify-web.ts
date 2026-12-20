import {
  AGGREGATE_RECRUITMENT_TITLE,
  BOUNTY_DISCUSSION_SIGNAL,
  BOUNTY_KEYWORDS,
  CAREER_LANDING_TITLE,
  CATEGORY_JOB_PATH_SEGMENT,
  COMPANY_WIDE_HIRING_ANNOUNCEMENT,
  COMPENSATION_EVIDENCE,
  EXPLICIT_UNPAID_SIGNAL,
  FREELANCE_SIGNAL,
  FUNCTIONAL_JOB_ID_PARAMS,
  HIRING_SIGNAL_EN,
  HIRING_SIGNAL_ZH,
  LISTING_AGGREGATION_TITLE,
  PAID_OSS_KEYWORDS,
  ROLE_TITLE_SIGNAL,
  UNRELATED_ARTICLE_TITLE,
  isJobSeekerOrSelfPromo,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyGeneralWebCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  return classifyGeneralWebRejection(ctx) ?? classifyGeneralWebOpportunity(ctx);
}

function hasFunctionalJobId(url: URL): boolean {
  return FUNCTIONAL_JOB_ID_PARAMS.some((k) => Boolean(url.searchParams.get(k)));
}

function classifyGeneralWebRejection(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { url, path, title, combined } = ctx;
  if (UNRELATED_ARTICLE_TITLE.test(title)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["career-advice-or-blog-article"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  if (isJobSeekerOrSelfPromo(title, combined)) {
    return {
      kind: "unrelated",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-seeker-or-self-promotion"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  const hasJobIdParam = hasFunctionalJobId(url);
  const isCareerLandingPath =
    !hasJobIdParam &&
    (path === "/" ||
      /^\/(?:careers?|jobs?|openings?|positions?|vacancies|join(?:-us)?|work-with-us|hiring|team|about)$/i.test(
        path,
      ));
  const isListingPath =
    !hasJobIdParam &&
    (/^\/(?:search|list|all|categories?|tags?|remote-[a-z-]+-jobs|bounties)$/i.test(
      path,
    ) ||
      CATEGORY_JOB_PATH_SEGMENT.test(path));

  if (
    AGGREGATE_RECRUITMENT_TITLE.test(title) ||
    LISTING_AGGREGATION_TITLE.test(title) ||
    isListingPath
  ) {
    return {
      kind: "listing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-listing-or-aggregation-page"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  if (
    CAREER_LANDING_TITLE.test(title) ||
    (isCareerLandingPath &&
      !HIRING_SIGNAL_EN.test(title) &&
      !HIRING_SIGNAL_ZH.test(title))
  ) {
    return {
      kind: "career-landing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["career-landing-page"],
      isAtsPosting: false,
      originType: "career-site",
    };
  }

  if (COMPANY_WIDE_HIRING_ANNOUNCEMENT.test(combined)) {
    return {
      kind: "career-landing-page",
      confidence: "inferred",
      accepted: false,
      signals: ["company-wide-hiring-announcement"],
      isAtsPosting: false,
      originType: "career-site",
    };
  }
  return undefined;
}

function classifyGeneralWebOpportunity(
  ctx: ClassifyContext,
): CandidateClassification {
  const { url, host, path, combined, signals } = ctx;
  const hasJobIdParam = hasFunctionalJobId(url);
  const isCareerHost = /^(?:careers|jobs|apply|talent|hiring)\./i.test(host);
  const hasIndividualJobPath =
    /\/(?:jobs?|careers?|positions?|postings?|openings?|requisitions?|vacancies|listing|roles?)\/[^/]+$/i.test(
      path,
    ) &&
    !/\/(?:apply|search|list|all|openings|jobs|careers|index)$/i.test(path) &&
    !CATEGORY_JOB_PATH_SEGMENT.test(path);
  const hasRole = ROLE_TITLE_SIGNAL.test(combined);
  const hasHiring =
    HIRING_SIGNAL_EN.test(combined) || HIRING_SIGNAL_ZH.test(combined);
  const hasComp = COMPENSATION_EVIDENCE.test(combined);

  if (
    !EXPLICIT_UNPAID_SIGNAL.test(combined) &&
    !BOUNTY_DISCUSSION_SIGNAL.test(combined)
  ) {
    if (BOUNTY_KEYWORDS.test(combined) && hasComp) {
      signals.push("web-bounty-with-compensation");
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
    if (PAID_OSS_KEYWORDS.test(combined) && hasComp) {
      signals.push("web-paid-open-source-with-compensation");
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
  }
  if ((isCareerHost && path !== "/") || hasIndividualJobPath || hasJobIdParam) {
    if (hasRole || hasHiring) {
      signals.push("career-site-posting-url");
      return {
        kind: "job-posting",
        confidence: "inferred",
        accepted: true,
        signals,
        isAtsPosting: false,
        originType: "career-site",
      };
    }
    return {
      kind: "uncertain",
      confidence: "unknown",
      accepted: false,
      signals: ["career-url-weak-role-signal"],
      isAtsPosting: false,
      originType: "career-site",
    };
  }

  if (FREELANCE_SIGNAL.test(combined) && hasRole && hasHiring) {
    signals.push("web-freelance-opportunity");
    return {
      kind: "freelance-opportunity",
      confidence: "inferred",
      accepted: true,
      signals,
      inferredEmploymentType: "freelance",
      isAtsPosting: false,
      originType: "web",
    };
  }

  if (hasHiring && hasRole) {
    signals.push("web-recruitment-post");
    return {
      kind: "recruitment-post",
      confidence: "inferred",
      accepted: true,
      signals,
      isAtsPosting: false,
      originType: "web",
    };
  }

  if ((hasRole && hasComp) || hasHiring) {
    return {
      kind: "uncertain",
      confidence: "unknown",
      accepted: false,
      signals: ["weak-opportunity-signal"],
      isAtsPosting: false,
      originType: "web",
    };
  }

  return {
    kind: "unrelated",
    confidence: "confirmed",
    accepted: false,
    signals: ["no-opportunity-evidence"],
    isAtsPosting: false,
    originType: "web",
  };
}
