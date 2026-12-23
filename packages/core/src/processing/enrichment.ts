import type { Observation } from "../follow-up.js";
import type { SearchRequest } from "../request.js";
import type { JobOpportunity } from "../result.js";
import {
  createDateOnlyPublicationWindow,
  createExactPublicationWindow,
} from "../temporal.js";
import {
  dispatchFollowUp,
  type FollowUpContext,
} from "../scheduler/follow-up.js";
import { canonicalPostingUrl } from "./canonical-url.js";
import { processJobs } from "./pipeline.js";
import { queryRelevanceScore } from "./ranking-criteria.js";
import { hasKnownValue } from "./shared.js";

function missing(job: JobOpportunity, key: keyof Observation["fields"]) {
  if (job.fieldStates?.[key] === "conflicting") return false;
  if (
    key === "publishedAt" &&
    job.publishedWindow &&
    job.publishedWindow.precision !== "unknown"
  )
    return false;
  if (key === "geoRestrictions" && job.geoEligibility) return false;
  return !hasKnownValue(job[key]);
}

const important = [
  "company",
  "locations",
  "remoteEligible",
  "geoRestrictions",
  "publishedAt",
  "applicationUrl",
] as const;
function needsDetails(job: JobOpportunity, request: SearchRequest) {
  if (
    job.listingAvailability &&
    !["unknown", "open"].includes(job.listingAvailability)
  )
    return false;
  if (queryRelevanceScore(request.query, job) <= 0) return false;
  return (
    important.some((key) => missing(job, key)) ||
    (request.filters?.visaSponsorship !== undefined &&
      missing(job, "visaSponsorship")) ||
    (request.filters?.employmentTypes && missing(job, "employmentTypes"))
  );
}

function setDate(job: JobOpportunity, date: string, reference: number) {
  if (Date.parse(date) > reference) return false;
  if (date.length === 10) {
    job.publishedWindow = createDateOnlyPublicationWindow(date) ?? undefined;
    if (!job.publishedWindow) return false;
  } else {
    job.publishedAt = date;
    job.publishedWindow = createExactPublicationWindow(date);
  }
  return true;
}
function applyObservation(
  job: JobOpportunity,
  observation: Observation,
  provider: string,
  reference: number,
) {
  const source = job.sources.find(
    (s) => s.provider === provider && s.url === observation.url,
  );
  if (!source) return;
  const { fields } = observation;
  for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
    const value = fields[key];
    if (!hasKnownValue(value) || !missing(job, key)) continue;
    if (key === "publishedAt" && !setDate(job, fields.publishedAt!, reference))
      continue;
    // A model's availability claim is evidence only.
    if (key !== "listingAvailability") {
      if (key !== "publishedAt") Object.assign(job, { [key]: value });
      (job.fieldStates ??= {})[key] = "inferred";
    }
    source.evidence.push({
      field: key,
      excerpt: "Structured extraction: " + JSON.stringify(value).slice(0, 200),
      status: "inferred",
    });
  }
}

function selectTargets(
  ctx: FollowUpContext,
  jobs: JobOpportunity[],
  request: SearchRequest,
  reference: number,
) {
  const { provider } = ctx;
  const policy = provider.enrichment;
  if (!policy) return new Map<string, JobOpportunity>();
  const preliminary = processJobs(
    jobs,
    { ...request, filters: { ...request.filters, unknownPolicy: "include" } },
    reference,
    jobs.length,
    { alreadyDeduplicated: true },
  );
  const targets = new Map<string, JobOpportunity>();
  const seen = new Set<string>();
  for (const { job } of preliminary.opportunities) {
    if (!needsDetails(job, request)) continue;
    const source = job.sources.find(
      (s) => s.provider === provider.id && policy.accepts(s.url),
    );
    if (!source) continue;
    const { url } = source;
    // A classified recruitment post may use a permalink outside known ATS paths.
    const canonical =
      canonicalPostingUrl(url) ??
      (source.evidence.some(
        (e) => e.field === "candidate_kind" && e.excerpt === "recruitment-post",
      )
        ? url
        : null);
    if (!canonical || seen.has(canonical)) continue;
    seen.add(canonical);
    targets.set(url, job);
    if (targets.size >= policy.maxCandidates) break;
  }
  return targets;
}
export async function enrichCandidates(
  ctx: FollowUpContext,
  jobs: JobOpportunity[],
  request: SearchRequest,
  reference: number,
) {
  const { provider, runtime } = ctx;
  const policy = provider.enrichment;
  if (!policy) return;
  const targets = selectTargets(ctx, jobs, request, reference);
  const batch = Math.min(5, runtime.providerPageSize);
  const urls = [...targets.keys()];
  for (let i = 0; i < policy.maxRequests && i * batch < urls.length; i++) {
    const group = urls.slice(i * batch, (i + 1) * batch);
    const outcome = await dispatchFollowUp(ctx, policy, {
      kind: "enrichment",
      urls: group,
    });
    if (!outcome) break;
    for (const obs of outcome.observations ?? []) {
      const job = targets.get(obs.url);
      if (job && group.includes(obs.url))
        applyObservation(job, obs, provider.id, reference);
    }
  }
}
