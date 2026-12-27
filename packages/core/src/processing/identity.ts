import type { JobOpportunity } from "../result.js";
import { canonicalPostingUrl, normalizeOriginUrl } from "./canonical-url.js";
import { canonicalEmployerScope, canonicalRequisitionToken } from "./shared.js";

function requisitionIdentities(job: JobOpportunity): string[] {
  const scope = canonicalEmployerScope(job);
  if (!scope) return [];
  const reqTokens = new Set<string>();
  for (const source of job.sources) {
    const token = canonicalRequisitionToken(source.employerRequisitionId);
    if (token) reqTokens.add(token);
  }
  // Never emit requisition merge keys if a single record internally carries conflicting IDs.
  if (reqTokens.size !== 1) return [];
  const [onlyToken] = reqTokens;
  return [JSON.stringify(["req", scope, onlyToken])];
}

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
  const reqs = requisitionIdentities(job);
  return [...new Set([...ids, ...urls, ...reqs])].sort();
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
    const cleanedUrl = canonical ?? normalizeOriginUrl(source.url);
    const reqToken = canonicalRequisitionToken(source.employerRequisitionId);
    const origin =
      cleanedUrl ??
      (source.postingId
        ? `${source.provider}:${source.postingId}`
        : source.url);
    originIdentities.add(origin);
    uniqueProviderObservations.add(
      JSON.stringify([
        source.provider,
        source.postingId ?? canonical ?? reqToken ?? cleanedUrl ?? source.url,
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
