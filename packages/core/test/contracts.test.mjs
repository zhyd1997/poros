import assert from "node:assert/strict";
import test from "node:test";
import {
  executionPolicySchema,
  jobOpportunitySchema,
  planFilterPushdown,
  ProviderRegistry,
  ProviderRegistryError,
  searchRequestSchema,
  supportedFilters,
} from "@workspace/core";

test("search requests preserve required false and separate ranking preferences", () => {
  const request = searchRequestSchema.parse({
    query: "  engineer ",
    filters: { remote: false },
    preferences: { remote: true },
  });
  assert.deepEqual(request, {
    query: "engineer",
    filters: { remote: false },
    preferences: { remote: true },
  });
});

for (const [label, input] of Object.entries({
  empty: { query: " " },
  unknown: { query: "dev", secret: "x" },
  invalidType: { query: "dev", filters: { employmentTypes: ["other"] } },
  invalidDate: { query: "dev", filters: { publishedFrom: "last week" } },
  invertedRange: {
    query: "dev",
    filters: {
      publishedFrom: "2026-01-01T00:00:00Z",
      publishedUntil: "2025-01-01T00:00:00Z",
    },
  },
}))
  test("request rejects " + label, () =>
    assert.equal(searchRequestSchema.safeParse(input).success, false),
  );

test("execution policy validates bounded integer settings, candidate limits, and provider budgets", () => {
  assert.equal(executionPolicySchema.parse({}).requestBudget, 3);
  const full = executionPolicySchema.parse({
    maxResults: 5,
    maxCandidates: 40,
    providerPageSize: 20,
    maxCandidatesPerProvider: 15,
  });
  assert.equal(full.maxResults, 5);
  assert.equal(full.maxCandidates, 40);
  assert.equal(full.providerPageSize, 20);
  assert.equal(full.maxCandidatesPerProvider, 15);
  for (const invalid of [
    { concurrency: 0 },
    { maxResults: -1 },
    { maxCandidates: 0 },
    { providerPageSize: -5 },
    { maxCandidatesPerProvider: 1.5 },
    { retries: 0.5 },
    { providerBudgets: { exa: 0 } },
    { deadlineMs: Infinity },
  ]) {
    assert.equal(executionPolicySchema.safeParse(invalid).success, false);
  }
});

test("registry accepts independent providers and reports lookup and registration errors", () => {
  const registry = new ProviderRegistry();
  const provider = {
    id: "independent",
    capabilities: { pagination: false, filters: ["remote"] },
    async searchPage() {
      throw Error("unused");
    },
  };
  registry.register(provider);
  assert.equal(registry.get(provider.id), provider);
  assert.deepEqual(registry.list(), [provider]);
  for (const [run, code] of [
    [() => registry.register(provider), "duplicate-provider"],
    [() => registry.get("unknown"), "unknown-provider"],
  ]) {
    assert.throws(
      run,
      (error) => error instanceof ProviderRegistryError && error.code === code,
    );
  }
  assert.throws(() => registry.register({ ...provider, id: "invalid id" }));
  assert.throws(() =>
    registry.register({
      ...provider,
      id: "other",
      capabilities: { pagination: true, filters: ["made-up"] },
    }),
  );
  assert.throws(() =>
    registry.register({
      ...provider,
      id: "bad-inclusive",
      capabilities: {
        pagination: false,
        filters: ["remote"],
        inclusiveSafeFilters: ["language"],
      },
    }),
  );
  assert.equal(registry.list().length, 1);
});

test("capability-aware filter pushdown withholds unsafe upstream filters under unknownPolicy=include", () => {
  const filters = { remote: false, locations: ["London"] };
  assert.deepEqual(
    supportedFilters(filters, { pagination: false, filters: ["remote"] }),
    { remote: false },
  );
  assert.deepEqual(filters.locations, ["London"]);

  const inclusiveFilters = {
    remote: true,
    language: "en",
    locations: ["London"],
    unknownPolicy: "include",
  };
  const plan = planFilterPushdown(inclusiveFilters, {
    pagination: true,
    filters: ["remote", "language"],
    inclusiveSafeFilters: ["language"],
  });
  assert.deepEqual(plan.upstream, { language: "en" });
  assert.deepEqual(plan.withheldForRecall, ["remote"]);
  assert.deepEqual(plan.localOnly.sort(), ["locations", "remote"]);

  // Without inclusiveSafeFilters, no filters are pushed under unknownPolicy=include.
  assert.deepEqual(
    supportedFilters(inclusiveFilters, {
      pagination: true,
      filters: ["remote", "language"],
    }),
    {},
  );
});

test("new filters, confirmed-only policy, ranking weights, totalRequestBudget, and retryJitterRatio validate cleanly", () => {
  const req = searchRequestSchema.parse({
    query: "TypeScript Engineer",
    filters: {
      geoRestrictions: ["CN", "US"],
      visaSponsorship: true,
      unknownPolicy: "confirmed-only",
    },
    preferences: {
      geoRestrictions: ["Worldwide"],
      workingHourOverlap: ["UTC+8"],
      visaSponsorship: true,
      preferQueryRelevance: true,
      preferEvidenceQuality: true,
      preferSourceReliability: true,
      weights: {
        skills: 3,
        recency: 2,
        queryRelevance: 1.5,
        titleRelevance: 2,
        eligibilityCertainty: 1,
      },
    },
  });
  assert.equal(req.filters.unknownPolicy, "confirmed-only");
  assert.equal(req.preferences.weights.skills, 3);
  assert.equal(
    searchRequestSchema.parse({
      query: "dev",
      preferences: { mode: "replace", skills: ["React"] },
    }).preferences.mode,
    "replace",
  );
  assert.equal(
    searchRequestSchema.safeParse({
      query: "dev",
      preferences: { mode: "invalid" },
    }).success,
    false,
  );
  assert.equal(
    searchRequestSchema.safeParse({
      query: "dev",
      preferences: { weights: { skills: 0 } },
    }).success,
    false,
  );
  const policy = executionPolicySchema.parse({
    totalRequestBudget: 5,
    retryJitterRatio: 0.25,
  });
  assert.equal(policy.totalRequestBudget, 5);
  assert.equal(policy.retryJitterRatio, 0.25);
  assert.equal(
    executionPolicySchema.safeParse({ retryJitterRatio: 1.5 }).success,
    false,
  );
  assert.equal(
    executionPolicySchema.safeParse({ totalRequestBudget: 0 }).success,
    false,
  );
  const registry = new ProviderRegistry();
  assert.throws(() =>
    registry.register({
      id: "bad-cap",
      capabilities: { pagination: false, filters: ["unknownPolicy"] },
      async searchPage() {
        throw Error("unused");
      },
    }),
  );
});

test("jobOpportunitySchema rejects contradictory fieldStates on null or empty fields", () => {
  const base = {
    title: "Engineer",
    company: null,
    excerpt: null,
    locations: null,
    remoteEligible: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    seniority: null,
    sources: [
      {
        provider: "mock",
        url: "https://example.org/jobs/1",
        postingId: "1",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  };
  assert.equal(
    jobOpportunitySchema.safeParse({
      ...base,
      fieldStates: { remoteEligible: "confirmed" },
    }).success,
    false,
  );
  assert.equal(
    jobOpportunitySchema.safeParse({
      ...base,
      locations: [],
      fieldStates: { locations: "inferred" },
    }).success,
    false,
  );
  assert.equal(
    jobOpportunitySchema.safeParse({
      ...base,
      fieldStates: { remoteEligible: "unknown", salary: "conflicting" },
    }).success,
    true,
  );
});
