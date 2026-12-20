import type {
  JobOpportunity,
  RankedOpportunity,
  TemporalStatus,
} from "../result.js";
import type {
  RankingCriterion,
  RankingMode,
  SearchRequest,
} from "../request.js";
import { evaluateGeoOutcome } from "../geography.js";
import {
  DEFAULT_PREFERENCE_WEIGHT,
  DEFAULT_RANKING_WEIGHTS,
  clamp01,
  eligibilityCertaintyScore,
  evidenceQualityScore,
  isFieldKnownForPreference,
  queryRelevanceScore,
  recencyScore,
  sourceReliabilityScore,
  titleRelevanceScore,
  weightedAverage,
} from "./ranking-criteria.js";
import { normalize, overlap, segmentOverlap } from "./shared.js";

export { weightedAverage };

type ContributionAdder = (
  criterion: RankingCriterion,
  score: number,
  defaultWeight?: number,
) => void;

interface DisabledFlags {
  queryRelevance: boolean;
  titleRelevance: boolean;
  evidenceQuality: boolean;
  sourceReliability: boolean;
  recency: boolean;
  eligibilityCertainty: boolean;
}

function createContributionAdder(
  mode: RankingMode,
  weights: NonNullable<SearchRequest["preferences"]>["weights"],
  contributions: RankedOpportunity["contributions"],
): ContributionAdder {
  const hasCustomWeights =
    weights !== undefined && Object.keys(weights).length > 0;
  const seen = new Set<RankingCriterion>();

  return (criterion, score, defaultWeight) => {
    if (seen.has(criterion)) return;
    seen.add(criterion);
    const bounded = clamp01(score);
    if (mode === "augment") {
      contributions.push({
        criterion,
        score: bounded,
        weight:
          weights?.[criterion] ?? defaultWeight ?? DEFAULT_PREFERENCE_WEIGHT,
      });
    } else if (hasCustomWeights) {
      contributions.push({
        criterion,
        score: bounded,
        weight: weights[criterion] ?? defaultWeight ?? 1,
      });
    } else {
      contributions.push({ criterion, score: bounded });
    }
  };
}

function resolveDisabledFlags(
  prefs: NonNullable<SearchRequest["preferences"]>,
): DisabledFlags {
  const queryRelevance = prefs.preferQueryRelevance === false;
  return {
    queryRelevance,
    titleRelevance:
      prefs.preferTitleRelevance === false ||
      (queryRelevance && prefs.preferTitleRelevance !== true),
    evidenceQuality: prefs.preferEvidenceQuality === false,
    sourceReliability: prefs.preferSourceReliability === false,
    recency: prefs.preferRecent === false,
    eligibilityCertainty: prefs.preferEligibilityCertainty === false,
  };
}

function addRoleFieldPreferences(params: {
  job: JobOpportunity;
  prefs: NonNullable<SearchRequest["preferences"]>;
  add: ContributionAdder;
}): void {
  const { job, prefs, add } = params;
  const entries: Array<[boolean, RankingCriterion, () => number]> = [
    [
      Boolean(prefs.skills),
      "skills",
      () =>
        isFieldKnownForPreference(job, "requiredSkills")
          ? overlap(prefs.skills!, job.requiredSkills) /
            new Set(prefs.skills!.map(normalize)).size
          : 0,
    ],
    [
      Boolean(prefs.locations),
      "locations",
      () =>
        isFieldKnownForPreference(job, "locations")
          ? Number(segmentOverlap(prefs.locations!, job.locations) > 0)
          : 0,
    ],
    [
      Boolean(prefs.employmentTypes),
      "employmentTypes",
      () =>
        isFieldKnownForPreference(job, "employmentTypes")
          ? Number(overlap(prefs.employmentTypes!, job.employmentTypes) > 0)
          : 0,
    ],
    [
      Boolean(prefs.timezones),
      "timezones",
      () =>
        isFieldKnownForPreference(job, "timezones")
          ? Number(overlap(prefs.timezones!, job.timezones) > 0)
          : 0,
    ],
    [
      prefs.remote !== undefined,
      "remote",
      () =>
        isFieldKnownForPreference(job, "remoteEligible")
          ? Number(prefs.remote === job.remoteEligible)
          : 0,
    ],
    [
      Boolean(prefs.seniority),
      "seniority",
      () =>
        isFieldKnownForPreference(job, "seniority")
          ? Number(
              normalize(prefs.seniority!) === normalize(job.seniority ?? ""),
            )
          : 0,
    ],
  ];
  for (const [enabled, criterion, compute] of entries) {
    if (enabled) add(criterion, compute(), DEFAULT_PREFERENCE_WEIGHT);
  }
}

function addCallerFieldPreferences(params: {
  job: JobOpportunity;
  prefs: NonNullable<SearchRequest["preferences"]>;
  reference: number;
  disabled: DisabledFlags;
  add: ContributionAdder;
}): void {
  const { job, prefs, reference, disabled, add } = params;
  addRoleFieldPreferences({ job, prefs, add });

  if (
    !disabled.recency &&
    (prefs.preferRecent === true || prefs.weights?.recency !== undefined)
  ) {
    add(
      "recency",
      recencyScore(job, reference, false),
      Math.max(DEFAULT_RANKING_WEIGHTS.recency, DEFAULT_PREFERENCE_WEIGHT),
    );
  }
  const eligibility: Array<[boolean, RankingCriterion, () => number]> = [
    [
      Boolean(prefs.geoRestrictions),
      "geoRestrictions",
      () =>
        isFieldKnownForPreference(job, "geoRestrictions")
          ? Number(evaluateGeoOutcome(prefs.geoRestrictions!, job) === "match")
          : 0,
    ],
    [
      Boolean(prefs.workingHourOverlap),
      "workingHourOverlap",
      () =>
        isFieldKnownForPreference(job, "workingHourOverlap")
          ? Number(
              segmentOverlap(
                prefs.workingHourOverlap!,
                job.workingHourOverlap,
              ) > 0,
            )
          : 0,
    ],
    [
      prefs.visaSponsorship !== undefined,
      "visaSponsorship",
      () =>
        isFieldKnownForPreference(job, "visaSponsorship")
          ? Number(prefs.visaSponsorship === job.visaSponsorship)
          : 0,
    ],
  ];
  for (const [enabled, criterion, compute] of eligibility) {
    if (enabled) add(criterion, compute(), DEFAULT_PREFERENCE_WEIGHT);
  }
}

function addCallerSignalPreferences(params: {
  job: JobOpportunity;
  request: SearchRequest;
  matchStatus: "confirmed" | "uncertain";
  uncertainFields: string[];
  prefs: NonNullable<SearchRequest["preferences"]>;
  disabled: DisabledFlags;
  add: ContributionAdder;
}): void {
  const { job, request, matchStatus, uncertainFields, prefs, disabled, add } =
    params;
  const weights = prefs.weights;
  const signals: Array<[boolean, RankingCriterion, () => number, number]> = [
    [
      !disabled.queryRelevance &&
        (prefs.preferQueryRelevance === true ||
          weights?.queryRelevance !== undefined),
      "queryRelevance",
      () => queryRelevanceScore(request.query, job),
      DEFAULT_RANKING_WEIGHTS.queryRelevance,
    ],
    [
      !disabled.titleRelevance &&
        (prefs.preferTitleRelevance === true ||
          weights?.titleRelevance !== undefined),
      "titleRelevance",
      () => titleRelevanceScore(request.query, job),
      DEFAULT_RANKING_WEIGHTS.titleRelevance,
    ],
    [
      !disabled.evidenceQuality &&
        (prefs.preferEvidenceQuality === true ||
          weights?.evidenceQuality !== undefined),
      "evidenceQuality",
      () => evidenceQualityScore(job),
      Math.max(
        DEFAULT_RANKING_WEIGHTS.evidenceQuality,
        DEFAULT_PREFERENCE_WEIGHT,
      ),
    ],
    [
      !disabled.sourceReliability &&
        (prefs.preferSourceReliability === true ||
          weights?.sourceReliability !== undefined),
      "sourceReliability",
      () => sourceReliabilityScore(job),
      Math.max(
        DEFAULT_RANKING_WEIGHTS.sourceReliability,
        DEFAULT_PREFERENCE_WEIGHT,
      ),
    ],
    [
      !disabled.eligibilityCertainty &&
        (prefs.preferEligibilityCertainty === true ||
          weights?.eligibilityCertainty !== undefined),
      "eligibilityCertainty",
      () => eligibilityCertaintyScore(job, matchStatus, uncertainFields),
      DEFAULT_RANKING_WEIGHTS.eligibilityCertainty,
    ],
  ];

  for (const [enabled, criterion, compute, weight] of signals) {
    if (enabled) add(criterion, compute(), weight);
  }
}

function addDefaultAugmentCriteria(params: {
  job: JobOpportunity;
  request: SearchRequest;
  reference: number;
  matchStatus: "confirmed" | "uncertain";
  uncertainFields: string[];
  disabled: DisabledFlags;
  add: ContributionAdder;
}): void {
  const {
    job,
    request,
    reference,
    matchStatus,
    uncertainFields,
    disabled,
    add,
  } = params;
  const defaults: Array<[boolean, RankingCriterion, () => number, number]> = [
    [
      !disabled.queryRelevance,
      "queryRelevance",
      () => queryRelevanceScore(request.query, job),
      DEFAULT_RANKING_WEIGHTS.queryRelevance,
    ],
    [
      !disabled.titleRelevance,
      "titleRelevance",
      () => titleRelevanceScore(request.query, job),
      DEFAULT_RANKING_WEIGHTS.titleRelevance,
    ],
    [
      !disabled.evidenceQuality,
      "evidenceQuality",
      () => evidenceQualityScore(job),
      DEFAULT_RANKING_WEIGHTS.evidenceQuality,
    ],
    [
      !disabled.sourceReliability,
      "sourceReliability",
      () => sourceReliabilityScore(job),
      DEFAULT_RANKING_WEIGHTS.sourceReliability,
    ],
    [
      !disabled.recency,
      "recency",
      () => recencyScore(job, reference, true),
      DEFAULT_RANKING_WEIGHTS.recency,
    ],
    [
      !disabled.eligibilityCertainty,
      "eligibilityCertainty",
      () => eligibilityCertaintyScore(job, matchStatus, uncertainFields),
      DEFAULT_RANKING_WEIGHTS.eligibilityCertainty,
    ],
  ];

  for (const [enabled, criterion, compute, weight] of defaults) {
    if (enabled) add(criterion, compute(), weight);
  }
}

export function rankOpportunity(params: {
  job: JobOpportunity;
  request: SearchRequest;
  reference: number;
  matchStatus: "confirmed" | "uncertain";
  temporalStatus: TemporalStatus;
  uncertainFields: string[];
}): RankedOpportunity {
  const {
    job,
    request,
    reference,
    matchStatus,
    temporalStatus,
    uncertainFields,
  } = params;
  const prefs = request.preferences ?? {};
  const mode: RankingMode = prefs.mode ?? "augment";
  const contributions: RankedOpportunity["contributions"] = [];
  const add = createContributionAdder(mode, prefs.weights, contributions);
  const disabled = resolveDisabledFlags(prefs);

  addCallerFieldPreferences({ job, prefs, reference, disabled, add });
  addCallerSignalPreferences({
    job,
    request,
    matchStatus,
    uncertainFields,
    prefs,
    disabled,
    add,
  });
  if (mode === "augment") {
    addDefaultAugmentCriteria({
      job,
      request,
      reference,
      matchStatus,
      uncertainFields,
      disabled,
      add,
    });
  }

  return {
    job,
    score: weightedAverage(contributions),
    matchStatus,
    temporalStatus,
    ...(uncertainFields.length > 0 ? { uncertainFields } : {}),
    contributions,
  };
}
