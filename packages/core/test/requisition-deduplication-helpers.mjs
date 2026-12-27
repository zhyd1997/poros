import assert from "node:assert/strict";
import {
  ProviderRegistry,
  SearchEngine,
  canonicalPostingUrl,
} from "@workspace/core";

export const REF_ISO = "2026-12-02T12:00:00Z";
export const REF_MS = Date.parse(REF_ISO);
export const PUBLISHED_ISO = "2026-12-01T09:00:00Z";

export const fixedClock = {
  now: () => REF_MS,
  monotonic: () => 0,
  random: () => 0,
  schedule: () => () => {},
};

export const emptyUsage = {
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
};

export function makeReqJob({
  provider,
  postingId,
  employerRequisitionId,
  url,
  applicationUrl,
  title = "Senior Systems Engineer",
  company = "Synthetic Systems",
  locations = ["London"],
  evidence = [],
  fieldStates,
  remoteEligible = false,
}) {
  return {
    title,
    language: "en",
    company,
    excerpt: `Role ${postingId ?? url} at ${company ?? "unknown"}`,
    locations,
    remoteEligible,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript", "Distributed Systems"],
    publishedAt: PUBLISHED_ISO,
    updatedAt: null,
    applicationUrl,
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: "senior",
    ...(fieldStates ? { fieldStates } : {}),
    sources: [
      {
        provider,
        url,
        postingId,
        ...(employerRequisitionId !== undefined
          ? { employerRequisitionId }
          : {}),
        retrievedAt: REF_ISO,
        evidence,
      },
    ],
  };
}

export function createIssue71Fixture() {
  const recordA = makeReqJob({
    provider: "provider-a",
    postingId: "pa-1001",
    employerRequisitionId: "R123",
    url: "https://careers.synthetic.example/jobs/pa-1001",
    applicationUrl: "https://apply.synthetic.example/jobs/apply-pa-1001",
    locations: ["London"],
    evidence: [
      { field: "requisition_id", excerpt: "R123", status: "confirmed" },
      { field: "location_raw", excerpt: "London", status: "confirmed" },
    ],
  });

  const recordB = makeReqJob({
    provider: "provider-b",
    postingId: "pb-2002",
    employerRequisitionId: "R123",
    url: "https://talent.synthetic-ats.example/postings/pb-2002",
    applicationUrl:
      "https://apply-ats.synthetic.example/postings/apply-pb-2002",
    locations: ["London, London, City of, United Kingdom"],
    evidence: [
      { field: "requisition_id", excerpt: "R123", status: "confirmed" },
      {
        field: "location_raw",
        excerpt: "London, London, City of, United Kingdom",
        status: "confirmed",
      },
    ],
  });

  const recordC = makeReqJob({
    provider: "provider-a",
    postingId: "pa-1002",
    employerRequisitionId: "R124",
    url: "https://careers.synthetic.example/jobs/pa-1002",
    applicationUrl: "https://apply.synthetic.example/jobs/apply-pa-1002",
    locations: ["London"],
    evidence: [
      { field: "requisition_id", excerpt: "R124", status: "confirmed" },
      { field: "location_raw", excerpt: "London", status: "confirmed" },
    ],
  });

  return { recordA, recordB, recordC };
}

export function assertDisjointBaselineIdentities(records) {
  const [a, b] = records;
  assert.notEqual(
    new URL(a.sources[0].url).hostname,
    new URL(b.sources[0].url).hostname,
  );
  const providerPostingKeys = records.map((r) =>
    JSON.stringify([r.sources[0].provider, r.sources[0].postingId]),
  );
  assert.equal(new Set(providerPostingKeys).size, records.length);

  const rawUrls = records.flatMap((r) => [r.sources[0].url, r.applicationUrl]);
  const canonicalUrls = rawUrls.map((u) => {
    const canon = canonicalPostingUrl(u);
    assert.ok(canon !== null, `Expected non-null canonical URL for ${u}`);
    return canon;
  });
  assert.equal(new Set(canonicalUrls).size, rawUrls.length);
}

export function permutations3([a, b, c]) {
  return [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ].map((perm) => structuredClone(perm));
}

export function runSyntheticSearch(
  recordsByProvider,
  query = "Systems Engineer",
) {
  const registry = new ProviderRegistry();
  const providerIds = Object.keys(recordsByProvider);
  for (const id of providerIds) {
    registry.register({
      id,
      capabilities: { pagination: false, filters: [] },
      async searchPage() {
        return {
          opportunities: structuredClone(recordsByProvider[id]),
          nextCursor: null,
          errors: [],
          usage: emptyUsage,
        };
      },
    });
  }
  const engine = new SearchEngine(registry, fixedClock);
  return engine.search({ query }, { providers: providerIds });
}

export function partition(jobs) {
  return jobs
    .map((job) => job.sources.map((s) => s.url).sort())
    .sort((a, b) => a[0].localeCompare(b[0]));
}
