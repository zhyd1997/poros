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

export function postingKey(source: JobSource) {
  return source.postingId === null
    ? null
    : JSON.stringify([source.provider, source.postingId]);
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

export type UrlCache = Map<string, ReturnType<typeof urlIdentity>>;

function postingUrls(
  job: JobOpportunity,
  urls: UrlCache,
  disputed: Set<string>,
) {
  const url = new Set<string>();

  function addUrl(raw: string, flagged?: boolean) {
    if (!urls.has(raw)) urls.set(raw, urlIdentity(raw));
    const value = urls.get(raw)!.posting;
    if (!value) return;
    url.add(value);
    if (flagged || job.disputedIdentities?.includes("url")) disputed.add(value);
  }

  if (job.applicationUrl)
    addUrl(job.applicationUrl, job.applicationUrlDisputed);
  for (const source of job.sources) addUrl(source.url, source.urlDisputed);
  return [...url];
}

function observedKeys(job: JobOpportunity, urls: UrlCache) {
  const { tokens, key } = requisitionIdentity(job);
  const disputed = new Set<string>();
  const posting: string[] = [];
  const url = postingUrls(job, urls, disputed);
  for (const source of job.sources) {
    const id = postingKey(source);
    if (!id) continue;
    posting.push(id);
    if (source.postingIdDisputed || job.disputedIdentities?.includes("posting"))
      disputed.add(id);
  }
  if (key && job.disputedIdentities?.includes("requisition")) disputed.add(key);
  return {
    posting,
    url,
    disputed,
    tokens,
    requisition: key ? [key] : [],
  };
}

// A legacy permalink is only a fallback for IDs. It never enters a merge index.
export function legacyUrl(job: JobOpportunity, urls: UrlCache) {
  let link = job.applicationUrl ? urls.get(job.applicationUrl) : undefined;
  if (!link) {
    for (const source of job.sources) {
      const candidate = urls.get(source.url)!;
      if (!link || candidate.origin < link.origin) link = candidate;
    }
  }
  return link && !link.landing && !link.posting ? link.origin : null;
}

// A trustworthy application link takes precedence over sorted posting sources.
// Apply a dispute to all aliases of the same canonical link.
export function opportunityUrls(job: JobOpportunity) {
  const urls: UrlCache = new Map();
  const disputed = new Set<string>();
  const postings = postingUrls(job, urls, disputed);
  const application = job.applicationUrl
    ? urls.get(job.applicationUrl)
    : undefined;
  const preferred =
    application?.posting && !disputed.has(application.posting)
      ? application.posting
      : postings.filter((key) => !disputed.has(key)).sort()[0];
  return {
    preferred: postings.length ? preferred : legacyUrl(job, urls),
    application: application?.origin,
    source: (source: JobSource) => urls.get(source.url)!.origin,
  };
}

export function identityOf(job: JobOpportunity, urls: UrlCache) {
  const keys = observedKeys(job, urls);
  const fallback = keys.url.length ? null : legacyUrl(job, urls);
  if (fallback && job.disputedIdentities?.includes("url"))
    keys.disputed.add(fallback);
  return {
    job,
    ...keys,
    legacy: fallback ? [fallback] : [],
    company: job.company ? normalizeCompany(job.company) : null,
    title: normalize(job.title),
    locations: job.locations?.map(
      (loc) => new Set(canonicalLocationTokens(loc)),
    ),
    postings: providerPostings(job),
  };
}

export type Identity = ReturnType<typeof identityOf>;

export function identities(job: JobOpportunity): string[] {
  const { posting, url, requisition } = observedKeys(job, new Map());
  return [...new Set([...posting, ...url, ...requisition])].sort();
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
