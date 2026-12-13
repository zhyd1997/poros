import type { JobOpportunity } from "../result.js";
import { effectiveGeoFieldState } from "../geography.js";
import {
  buildJobSearchableText,
  matchesKeyword,
  scoreTermMatches,
  tokenizeSearchQuery,
} from "../keywords.js";
import {
  publicationRecencyScore,
  resolveJobPublicationWindow,
} from "../temporal.js";
import { analyzeSourceCorroboration } from "./identity.js";
import {
  effectiveCandidateClassificationState,
  fieldStateOf,
  normalize,
} from "./shared.js";

export const DEFAULT_RANKING_WEIGHTS: Record<
  | "queryRelevance"
  | "titleRelevance"
  | "evidenceQuality"
  | "sourceReliability"
  | "recency"
  | "eligibilityCertainty",
  number
> = {
  queryRelevance: 0.35,
  titleRelevance: 0.2,
  evidenceQuality: 0.15,
  sourceReliability: 0.1,
  recency: 0.1,
  eligibilityCertainty: 0.1,
};

export const DEFAULT_PREFERENCE_WEIGHT = 0.25;

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function weightedAverage(
  contributions: { score: number; weight?: number }[],
): number {
  if (!contributions.length) return 0;
  let maxWeight = 0;
  for (const item of contributions) {
    const w = item.weight ?? 1;
    if (w > maxWeight) maxWeight = w;
  }
  if (!(maxWeight > 0) || !Number.isFinite(maxWeight)) return 0;
  let weightedSum = 0;
  let totalScaledWeight = 0;
  for (const item of contributions) {
    const scaled = (item.weight ?? 1) / maxWeight;
    weightedSum += clamp01(item.score) * scaled;
    totalScaledWeight += scaled;
  }
  return totalScaledWeight > 0 ? clamp01(weightedSum / totalScaledWeight) : 0;
}

export function isFieldKnownForPreference(
  job: JobOpportunity,
  field: keyof JobOpportunity,
): boolean {
  const state =
    field === "geoRestrictions"
      ? effectiveGeoFieldState(job)
      : fieldStateOf(job, field);
  return state === "confirmed" || state === "inferred";
}

export function titleRelevanceScore(
  query: string,
  job: JobOpportunity,
): number {
  const normQuery = normalize(query);
  const terms = tokenizeSearchQuery(query);
  if (!terms.length) return 0;
  const title = normalize(job.title);
  if (title === normQuery) return 1;
  const tokenRatio = scoreTermMatches(terms, title);
  const phraseBonus =
    normQuery.length > 1 && matchesKeyword(title, normQuery) ? 0.15 : 0;
  return clamp01(tokenRatio * 0.85 + phraseBonus);
}

export function queryRelevanceScore(
  query: string,
  job: JobOpportunity,
): number {
  const terms = tokenizeSearchQuery(query);
  if (!terms.length) return 0;
  const titleScore = titleRelevanceScore(query, job);
  const body = buildJobSearchableText(job);
  const bodyScore = scoreTermMatches(terms, body);
  return clamp01(titleScore * 0.7 + bodyScore * 0.3);
}

const EVIDENCE_QUALITY_FIELDS: readonly (keyof JobOpportunity)[] = [
  "company",
  "locations",
  "remoteEligible",
  "employmentTypes",
  "salary",
  "requiredSkills",
  "publishedAt",
  "applicationUrl",
  "seniority",
];

export function evidenceQualityScore(job: JobOpportunity): number {
  let filled = 0;
  for (const field of EVIDENCE_QUALITY_FIELDS) {
    const state = fieldStateOf(job, field);
    if (state === "confirmed") filled += 1;
    else if (state === "inferred") filled += 0.6;
  }
  const base = 0.25 + 0.6 * (filled / EVIDENCE_QUALITY_FIELDS.length);
  const evidenceBonus = job.sources.some((s) => s.evidence.length > 0)
    ? 0.05
    : 0;
  const corr = analyzeSourceCorroboration(job);
  const corroborationBonus = corr.hasIndependentCorroboration
    ? 0.1
    : corr.uniqueProviders > 1
      ? 0.04
      : 0;
  return clamp01(base + evidenceBonus + corroborationBonus);
}

export function sourceReliabilityScore(job: JobOpportunity): number {
  const hasPostingId = job.sources.some((s) => s.postingId !== null);
  const hasDirectApply = job.applicationUrl !== null;
  const corr = analyzeSourceCorroboration(job);
  const hasConflict = Object.values(job.fieldStates ?? {}).some(
    (s) => s === "conflicting",
  );
  let score = 0.45;
  if (hasPostingId) score += 0.2;
  if (hasDirectApply) score += 0.15;
  if (corr.hasIndependentCorroboration) score += 0.15;
  else if (corr.uniqueProviders > 1) score += 0.05;
  if (hasConflict) score -= 0.15;
  return clamp01(score);
}

export function recencyScore(
  job: JobOpportunity,
  reference: number,
  neutralWhenUnknown: boolean,
): number {
  const resolved = resolveJobPublicationWindow(
    job,
    reference,
    fieldStateOf(job, "publishedAt"),
  );
  return publicationRecencyScore(
    resolved.window,
    resolved.state,
    reference,
    neutralWhenUnknown,
  );
}

export function eligibilityCertaintyScore(
  job: JobOpportunity,
  matchStatus: "confirmed" | "uncertain",
  uncertainFields: string[],
): number {
  if (matchStatus === "confirmed") return 1;
  const clsState = effectiveCandidateClassificationState(job);
  const clsPenalty =
    clsState === "unknown" || clsState === "conflicting" ? 0.25 : 0;
  return clamp01(
    0.7 - clsPenalty - 0.1 * Math.max(0, uncertainFields.length - 1),
  );
}
