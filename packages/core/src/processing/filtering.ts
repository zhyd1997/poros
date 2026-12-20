import type { JobOpportunity, TemporalStatus } from "../result.js";
import type { SearchRequest, UnknownPolicy } from "../request.js";
import {
  effectiveGeoFieldState,
  evaluateGeoEligibilityField,
  remoteEligibilityMatches,
} from "../geography.js";
import { buildJobSearchableText, matchesKeyword } from "../keywords.js";
import {
  classifyTemporalStatus,
  evaluatePublicationWindow,
  resolveJobPublicationWindow,
  type PublicationWindow,
} from "../temporal.js";
import {
  effectiveCandidateClassificationState,
  fieldStateOf,
  hasKnownValue,
  languageMatches,
  overlap,
  segmentOverlap,
} from "./shared.js";

export type FieldEvaluation =
  | "confirmed-match"
  | "confirmed-mismatch"
  | "inferred-match"
  | "inferred-mismatch"
  | "unknown"
  | "conflicting";

export interface FilterEvaluationResult {
  pass: boolean;
  matchStatus: "confirmed" | "uncertain";
  temporalStatus: TemporalStatus;
  uncertainFields: string[];
}

export function evaluateField(
  job: JobOpportunity,
  jobField: keyof JobOpportunity,
  matches: () => boolean,
): FieldEvaluation {
  const state = fieldStateOf(job, jobField);
  if (state === "conflicting") return "conflicting";
  if (state === "unknown" || !hasKnownValue(job[jobField])) return "unknown";
  const matched = matches();
  if (state === "confirmed") {
    return matched ? "confirmed-match" : "confirmed-mismatch";
  }
  return matched ? "inferred-match" : "inferred-mismatch";
}

export function applyPolicy(
  evaluation: FieldEvaluation,
  policy: UnknownPolicy,
  filterField: string,
  uncertainFields: string[],
): boolean {
  switch (evaluation) {
    case "confirmed-match":
      return true;
    case "confirmed-mismatch":
      return false;
    case "inferred-match":
      if (policy === "confirmed-only") return false;
      // Both "strict" (backward-compatible) and "include" accept inferred matches as uncertain.
      uncertainFields.push(filterField);
      return true;
    case "inferred-mismatch":
    case "unknown":
    case "conflicting":
      if (policy === "include") {
        uncertainFields.push(filterField);
        return true;
      }
      return false;
  }
}

function checkCandidateClassification(
  job: JobOpportunity,
  policy: UnknownPolicy,
  uncertainFields: string[],
): boolean {
  const clsState = effectiveCandidateClassificationState(job);
  if (
    clsState !== "inferred" &&
    clsState !== "unknown" &&
    clsState !== "conflicting"
  ) {
    return true;
  }
  if (policy === "confirmed-only") return false;
  uncertainFields.push("candidateClassification");
  return true;
}

function checkEligibilityFields(
  job: JobOpportunity,
  filters: NonNullable<SearchRequest["filters"]>,
  policy: UnknownPolicy,
  uncertainFields: string[],
): boolean {
  const checks: Array<[boolean, string, () => FieldEvaluation]> = [
    [
      filters.remote !== undefined,
      "remote",
      () =>
        evaluateField(job, "remoteEligible", () =>
          remoteEligibilityMatches(job, filters.remote!),
        ),
    ],
    [
      filters.visaSponsorship !== undefined,
      "visaSponsorship",
      () =>
        evaluateField(
          job,
          "visaSponsorship",
          () => filters.visaSponsorship === job.visaSponsorship,
        ),
    ],
    [
      filters.locations !== undefined,
      "locations",
      () =>
        evaluateField(
          job,
          "locations",
          () => segmentOverlap(filters.locations!, job.locations) > 0,
        ),
    ],
    [
      filters.geoRestrictions !== undefined,
      "geoRestrictions",
      () =>
        evaluateGeoEligibilityField(
          filters.geoRestrictions!,
          job,
          effectiveGeoFieldState(job),
        ),
    ],
    [
      filters.employmentTypes !== undefined,
      "employmentTypes",
      () =>
        evaluateField(
          job,
          "employmentTypes",
          () => overlap(filters.employmentTypes!, job.employmentTypes) > 0,
        ),
    ],
    [
      filters.language !== undefined,
      "language",
      () =>
        evaluateField(
          job,
          "language",
          () =>
            job.language !== null &&
            languageMatches(filters.language!, job.language),
        ),
    ],
  ];

  for (const [enabled, field, evaluate] of checks) {
    if (!enabled) continue;
    if (!applyPolicy(evaluate(), policy, field, uncertainFields)) return false;
  }
  return true;
}

function checkTemporalFilter(params: {
  filters: NonNullable<SearchRequest["filters"]>;
  window: PublicationWindow;
  state: "confirmed" | "inferred" | "unknown" | "conflicting";
  fromMs: number | null;
  untilMs: number | null;
  policy: UnknownPolicy;
  uncertainFields: string[];
}): boolean {
  const { filters, window, state, fromMs, untilMs, policy, uncertainFields } =
    params;
  if (!filters.publishedFrom && !filters.publishedUntil) return true;
  const evalResult = evaluatePublicationWindow(window, state, fromMs, untilMs);
  return applyPolicy(evalResult, policy, "publishedAt", uncertainFields);
}

function checkKeywordFilters(
  job: JobOpportunity,
  filters: NonNullable<SearchRequest["filters"]>,
): boolean {
  if (!filters.includeKeywords?.length && !filters.excludeKeywords?.length) {
    return true;
  }
  const content = buildJobSearchableText(job);
  const includesOk = (filters.includeKeywords ?? []).every((word) =>
    matchesKeyword(content, word),
  );
  if (!includesOk) return false;
  return !(filters.excludeKeywords ?? []).some((word) =>
    matchesKeyword(content, word),
  );
}

export function evaluateNonTemporalFilters(
  job: JobOpportunity,
  filters: NonNullable<SearchRequest["filters"]>,
): boolean {
  const { publishedFrom: _from, publishedUntil: _until, ...rest } = filters;
  return evaluateFilters(job, rest, 0).pass;
}

export function evaluateFilters(
  job: JobOpportunity,
  filters: NonNullable<SearchRequest["filters"]>,
  reference: number,
): FilterEvaluationResult {
  const policy: UnknownPolicy = filters.unknownPolicy ?? "strict";
  const uncertainFields: string[] = [];
  const fromMs = filters.publishedFrom
    ? Date.parse(filters.publishedFrom)
    : null;
  const untilMs = filters.publishedUntil
    ? Date.parse(filters.publishedUntil)
    : null;
  const resolvedTemporal = resolveJobPublicationWindow(
    job,
    reference,
    fieldStateOf(job, "publishedAt"),
  );
  const temporalStatus = classifyTemporalStatus(
    resolvedTemporal.window,
    resolvedTemporal.state,
    fromMs,
    untilMs,
  );
  const reject = (): FilterEvaluationResult => ({
    pass: false,
    matchStatus: "confirmed",
    temporalStatus,
    uncertainFields,
  });

  if (!checkCandidateClassification(job, policy, uncertainFields)) {
    return reject();
  }
  if (!checkEligibilityFields(job, filters, policy, uncertainFields)) {
    return reject();
  }
  const temporalOk = checkTemporalFilter({
    filters,
    window: resolvedTemporal.window,
    state: resolvedTemporal.state,
    fromMs,
    untilMs,
    policy,
    uncertainFields,
  });
  if (!temporalOk) return reject();
  if (!checkKeywordFilters(job, filters)) return reject();

  return {
    pass: true,
    matchStatus: uncertainFields.length > 0 ? "uncertain" : "confirmed",
    temporalStatus,
    uncertainFields,
  };
}
