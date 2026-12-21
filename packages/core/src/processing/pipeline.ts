import type { JobOpportunity, RankedOpportunity } from "../result.js";
import type { SearchRequest } from "../request.js";
import { deduplicateJobs } from "./deduplication.js";
import { evaluateFilters } from "./filtering.js";
import { identities } from "./identity.js";
import { rankOpportunity } from "./ranking.js";
import { compare } from "./shared.js";

function tieBreakKey(entry: RankedOpportunity): string {
  return JSON.stringify([
    identities(entry.job),
    entry.job.sources[0]?.url,
    entry.job.title,
  ]);
}

function compareRankedOpportunities(
  a: RankedOpportunity,
  b: RankedOpportunity,
): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.matchStatus !== b.matchStatus) {
    return a.matchStatus === "confirmed" ? -1 : 1;
  }
  return compare(tieBreakKey(a), tieBreakKey(b));
}

export function processJobs(
  jobs: JobOpportunity[],
  request: SearchRequest,
  reference: number,
  limit: number,
  options: { alreadyDeduplicated?: boolean } = {},
) {
  const unique = options.alreadyDeduplicated
    ? jobs
    : deduplicateJobs(jobs, reference);
  const ranked: RankedOpportunity[] = [];
  for (const job of unique) {
    const evaluation = evaluateFilters(job, request.filters ?? {}, reference);
    if (!evaluation.pass) continue;
    ranked.push(
      rankOpportunity({
        job,
        request,
        reference,
        matchStatus: evaluation.matchStatus,
        temporalStatus: evaluation.temporalStatus,
        uncertainFields: evaluation.uncertainFields,
      }),
    );
  }
  ranked.sort(compareRankedOpportunities);
  return {
    opportunities: ranked.slice(0, limit),
    unique: unique.length,
    totalMatched: ranked.length,
    filteredOut: unique.length - ranked.length,
  };
}
