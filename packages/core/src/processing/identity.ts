import type { JobOpportunity, JobSource } from "../result.js";
import { urlIdentity } from "./canonical-url.js";
import {
  canonicalEmployerScope,
  canonicalLocationTokens,
  canonicalRequisitionToken,
  normalize,
  normalizeCompany,
} from "./shared.js";

export function sourceRequisitionScope(job: JobOpportunity, source: JobSource) {
  // A legacy multi-source record cannot say who supplied the employer.
  const confirmed =
    source.requisitionScopeConfirmed ?? job.sources.length === 1;
  return confirmed ? canonicalEmployerScope(job) : null;
}

export function requisitionIdentity(job: JobOpportunity) {
  const tokens = new Set<string>();
  let scope: string | null = null;
  for (const source of job.sources) {
    const token = canonicalRequisitionToken(source.employerRequisitionId);
    if (!token) continue;
    tokens.add(token);
    scope ??= sourceRequisitionScope(job, source);
  }
  const key =
    scope && tokens.size === 1
      ? JSON.stringify(["req", scope, ...tokens])
      : null;
  return { tokens: [...tokens], key };
}

function postingKeys(job: JobOpportunity) {
  return job.sources.flatMap((source) =>
    source.postingId === null
      ? []
      : [JSON.stringify([source.provider, source.postingId])],
  );
}

function providerPostings(job: JobOpportunity) {
  const postings = new Map<string, string>();
  for (const { provider, postingId } of job.sources) {
    if (postingId === null) continue;
    const previous = postings.get(provider);
    if (previous !== undefined && previous !== postingId) return null;
    postings.set(provider, postingId);
  }
  return postings;
}

function urlKeys(job: JobOpportunity) {
  const urls = new Set(job.sources.map((source) => source.url));
  if (job.applicationUrl) urls.add(job.applicationUrl);
  return [...urls].map(urlIdentity);
}

export function identityOf(job: JobOpportunity) {
  const { tokens, key } = requisitionIdentity(job);
  const urls = urlKeys(job);
  return {
    job,
    tokens,
    company: job.company ? normalizeCompany(job.company) : null,
    title: normalize(job.title),
    locations: job.locations?.map(
      (loc) => new Set(canonicalLocationTokens(loc)),
    ),
    postings: providerPostings(job),
    posting: postingKeys(job),
    url: urls.flatMap((u) => u.posting ?? []),
    origin: urls.map((u) => u.origin),
    requisition: key ? [key] : [],
  };
}

export type Identity = ReturnType<typeof identityOf>;

export function identities(job: JobOpportunity): string[] {
  const keys = new Set(postingKeys(job));
  for (const { posting } of urlKeys(job)) if (posting) keys.add(posting);
  const { key } = requisitionIdentity(job);
  if (key) keys.add(key);
  return [...keys].sort();
}

// Repeated observations of a provider posting can link several origin URLs.
// Follow those aliases transitively so order cannot change corroboration.
function rootOrigin(aliases: Map<string, string>, origin: string): string {
  let root = origin;
  while (aliases.get(root) !== root) {
    const parent = aliases.get(root)!;
    aliases.set(root, aliases.get(parent)!);
    root = parent;
  }
  return root;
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
  const origins = new Map<string, string>();
  const observationOrigins = new Map<string, string>();

  for (const source of job.sources) {
    providers.add(source.provider);
    const { origin, posting } = urlIdentity(source.url);
    const observation = JSON.stringify([
      source.provider,
      source.postingId ??
        posting ??
        canonicalRequisitionToken(source.employerRequisitionId) ??
        origin,
    ]);
    const previous = observationOrigins.get(observation);
    observationOrigins.set(observation, origin);
    if (!origins.has(origin)) origins.set(origin, origin);
    if (previous)
      origins.set(rootOrigin(origins, previous), rootOrigin(origins, origin));
  }

  const uniqueProviders = providers.size;
  let uniqueOriginIdentities = 0;
  for (const [origin, parent] of origins)
    if (origin === parent) uniqueOriginIdentities++;
  const repeatedObservations = Math.max(
    0,
    job.sources.length - observationOrigins.size,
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
