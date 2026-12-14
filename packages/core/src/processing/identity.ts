import type { JobOpportunity } from "../result.js";
import { canonicalPostingUrl } from "./canonical-url.js";

export function identities(job: JobOpportunity): string[] {
  const ids = job.sources.flatMap((source) =>
    source.postingId === null
      ? []
      : [JSON.stringify([source.provider, source.postingId])],
  );
  const urls = [
    job.applicationUrl,
    ...job.sources.map((source) => source.url),
  ].flatMap((raw) => (raw ? (canonicalPostingUrl(raw) ?? []) : []));
  return [...new Set([...ids, ...urls])].sort();
}

export interface SourceCorroboration {
  uniqueProviders: number;
  uniqueOriginIdentities: number;
  repeatedObservations: number;
  hasIndependentCorroboration: boolean;
}

/**
 * Analyze source provenance to distinguish repeated query observations and
 * same-ATS-URL multi-provider retrieval from independent source corroboration.
 */
export function analyzeSourceCorroboration(
  job: JobOpportunity,
): SourceCorroboration {
  const providers = new Set<string>();
  const originIdentities = new Set<string>();
  const uniqueProviderObservations = new Set<string>();

  for (const source of job.sources) {
    providers.add(source.provider);
    const canonical = canonicalPostingUrl(source.url);
    const origin =
      canonical ??
      (source.postingId
        ? `${source.provider}:${source.postingId}`
        : source.url);
    originIdentities.add(origin);
    uniqueProviderObservations.add(
      JSON.stringify([
        source.provider,
        source.postingId ?? canonical ?? source.url,
      ]),
    );
  }

  const uniqueProviders = providers.size;
  const uniqueOriginIdentities = originIdentities.size;
  const repeatedObservations = Math.max(
    0,
    job.sources.length - uniqueProviderObservations.size,
  );
  const hasIndependentCorroboration =
    uniqueProviders > 1 && uniqueOriginIdentities > 1;

  return {
    uniqueProviders,
    uniqueOriginIdentities,
    repeatedObservations,
    hasIndependentCorroboration,
  };
}
