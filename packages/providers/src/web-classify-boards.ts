import {
  AGGREGATE_RECRUITMENT_TITLE,
  CAREER_LANDING_TITLE,
  CATEGORY_JOB_PATH_SEGMENT,
  JOB_BOARD_HOSTS,
  LISTING_AGGREGATION_TITLE,
} from "./web-classify-signals.js";
import type {
  CandidateClassification,
  ClassifyContext,
} from "./web-classify-types.js";

export function classifyJobBoardCandidate(
  ctx: ClassifyContext,
): CandidateClassification | undefined {
  const { host, path, title, signals } = ctx;
  // 5. Public job boards & startup hiring platforms.
  if (JOB_BOARD_HOSTS.has(host)) {
    const isCategoryListingPath = CATEGORY_JOB_PATH_SEGMENT.test(path);
    const isIndividualBoardPosting =
      !isCategoryListingPath &&
      ((host.endsWith("wellfound.com") && /^\/jobs\/\d+/i.test(path)) ||
        (host.endsWith("workatastartup.com") && /^\/jobs\/\d+/i.test(path)) ||
        (host.endsWith("ycombinator.com") &&
          /^\/companies\/[^/]+\/jobs\/[^/]+$/i.test(path)) ||
        (host.endsWith("remoteok.com") &&
          /^\/remote-jobs\/[^/]+$/i.test(path) &&
          !/-jobs$/i.test(path)) ||
        (host.endsWith("weworkremotely.com") &&
          /^\/remote-jobs\/[^/]+$/i.test(path)) ||
        (host.endsWith("himalayas.app") &&
          /^\/companies\/[^/]+\/jobs\/[^/]+$/i.test(path)) ||
        (host.endsWith("remotive.com") &&
          /^\/remote-jobs\/[^/]+\/[^/]+$/i.test(path)));

    if (
      isIndividualBoardPosting &&
      !LISTING_AGGREGATION_TITLE.test(title) &&
      !AGGREGATE_RECRUITMENT_TITLE.test(title) &&
      !CAREER_LANDING_TITLE.test(title)
    ) {
      signals.push("job-board-posting-url");
      return {
        kind: "job-posting",
        confidence: "confirmed",
        accepted: true,
        signals,
        isAtsPosting: false,
        originType: "job-board",
      };
    }
    return {
      kind: "listing-page",
      confidence: "confirmed",
      accepted: false,
      signals: ["job-board-listing-or-directory"],
      isAtsPosting: false,
      originType: "job-board",
    };
  }
  return undefined;
}
