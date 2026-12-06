import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeSourceCorroboration,
  canonicalPostingUrl,
  EXECUTION_LIMITS,
  executionPolicySchema,
  jobOpportunitySchema,
  planFilterPushdown,
  ProviderRegistry,
  ProviderRegistryError,
  searchRequestSchema,
  supportedFilters,
  validateProviderExecutionPlan,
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

test("canonicalPostingUrl preserves functional params, strips tracking params, and rejects generic landing pages", () => {
  assert.equal(
    canonicalPostingUrl(
      "https://job-boards.greenhouse.io/acme/jobs/42?utm_source=x&gh_src=y",
    ),
    "https://boards.greenhouse.io/acme/jobs/42",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://boards.eu.greenhouse.io/acme/jobs/42?utm_medium=web",
    ),
    "https://boards.eu.greenhouse.io/acme/jobs/42",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://news.ycombinator.com/item?id=12345&utm_source=rss",
    ),
    "https://news.ycombinator.com/item?id=12345",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://careers.acme.com/jobs/eng?req=R-42&utm_campaign=q2",
    ),
    "https://careers.acme.com/jobs/eng?req=R-42",
  );
  assert.equal(
    canonicalPostingUrl("https://www.v2ex.com/t/999999?p=2"),
    "https://v2ex.com/t/999999",
  );
  assert.equal(canonicalPostingUrl("https://acme.com/careers"), null);
  assert.equal(canonicalPostingUrl("https://acme.com/jobs/apply"), null);
});

test("analyzeSourceCorroboration distinguishes repeated variants and same-URL retrieval from independent corroboration", () => {
  const base = jobOpportunitySchema.parse({
    title: "Engineer",
    company: "Acme",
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
        provider: "exa",
        url: "https://boards.greenhouse.io/acme/jobs/42",
        postingId: "gh-42",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
      {
        provider: "exa",
        url: "https://boards.greenhouse.io/acme/jobs/42?utm_source=v2",
        postingId: "gh-42",
        retrievedAt: "2026-06-01T00:01:00Z",
        evidence: [],
      },
    ],
  });
  const repeated = analyzeSourceCorroboration(base);
  assert.equal(repeated.uniqueProviders, 1);
  assert.equal(repeated.repeatedObservations, 1);
  assert.equal(repeated.hasIndependentCorroboration, false);

  const sameAtsTwoSearchEngines = analyzeSourceCorroboration({
    ...base,
    sources: [
      base.sources[0],
      {
        provider: "firecrawl",
        url: "https://job-boards.greenhouse.io/acme/jobs/42",
        postingId: "fc-42",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
  assert.equal(sameAtsTwoSearchEngines.uniqueProviders, 2);
  assert.equal(sameAtsTwoSearchEngines.uniqueOriginIdentities, 1);
  assert.equal(sameAtsTwoSearchEngines.hasIndependentCorroboration, false);

  const independent = analyzeSourceCorroboration({
    ...base,
    sources: [
      base.sources[0],
      {
        provider: "jobo",
        url: "https://connect.jobo.world/jobs/acme-42",
        postingId: "jobo-42",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
  assert.equal(independent.uniqueProviders, 2);
  assert.equal(independent.uniqueOriginIdentities, 2);
  assert.equal(independent.hasIndependentCorroboration, true);
});

test("ATS URL canonicalization regression covers Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Recruitee, and Teamtailor", () => {
  assert.equal(
    canonicalPostingUrl(
      "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply?lever-origin=applied",
    ),
    "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-123456789abc/application?utm_source=x",
    ),
    "https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-123456789abc",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/London/Engineer_R123/apply",
    ),
    "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/London/Engineer_R123",
  );
  assert.equal(
    canonicalPostingUrl("https://jobs.smartrecruiters.com/Acme/743999123456"),
    "https://jobs.smartrecruiters.com/Acme/743999123456",
  );
  assert.equal(
    canonicalPostingUrl("https://apply.workable.com/acme/j/ABC123DEF0/"),
    "https://apply.workable.com/acme/j/ABC123DEF0",
  );
  assert.equal(
    canonicalPostingUrl("https://acme.recruitee.com/o/senior-engineer"),
    "https://acme.recruitee.com/o/senior-engineer",
  );
  assert.equal(
    canonicalPostingUrl("https://acme.teamtailor.com/jobs/123456-engineer"),
    "https://acme.teamtailor.com/jobs/123456-engineer",
  );
});

test("temporal helpers preserve date-only intervals and relative phrases against fixed referenceTime", async () => {
  const {
    createDateOnlyPublicationWindow,
    deriveRelativeTemporalWindow,
    evaluatePublicationWindow,
  } = await import("@workspace/core");

  const ref = Date.parse("2026-06-02T12:00:00Z");
  const dateWin = createDateOnlyPublicationWindow("2026-05-31");
  assert.deepEqual(dateWin, {
    precision: "date-only",
    earliest: "2026-05-31T00:00:00Z",
    latest: "2026-05-31T23:59:59.999Z",
    originalText: "2026-05-31",
  });
  // 48h window from 2026-06-02T12:00:00Z starts at 2026-05-31T12:00:00Z -> overlaps 2026-05-31 partially -> unknown!
  assert.equal(
    evaluatePublicationWindow(
      dateWin,
      "confirmed",
      Date.parse("2026-05-31T12:00:00Z"),
      null,
    ),
    "unknown",
  );
  // Fully inside window (2026-06-01 >= 2026-05-31T12:00:00Z) -> confirmed-match!
  assert.equal(
    evaluatePublicationWindow(
      createDateOnlyPublicationWindow("2026-06-01"),
      "confirmed",
      Date.parse("2026-05-31T12:00:00Z"),
      null,
    ),
    "confirmed-match",
  );
  // Fully before window (2026-05-30 < 2026-05-31T12:00:00Z) -> confirmed-mismatch!
  assert.equal(
    evaluatePublicationWindow(
      createDateOnlyPublicationWindow("2026-05-30"),
      "confirmed",
      Date.parse("2026-05-31T12:00:00Z"),
      null,
    ),
    "confirmed-mismatch",
  );

  // Relative phrases derived strictly against fixed ref:
  const rel14h = deriveRelativeTemporalWindow("14 hours ago", ref);
  assert.equal(rel14h.precision, "relative");
  assert.equal(
    evaluatePublicationWindow(rel14h, "inferred", ref - 24 * 3600_000, null),
    "inferred-match",
  );
  const rel30plus = deriveRelativeTemporalWindow("30+ days ago", ref);
  assert.equal(rel30plus.precision, "approximate");
  assert.equal(rel30plus.earliest, null);
  assert.equal(
    evaluatePublicationWindow(rel30plus, "inferred", ref - 7 * 86400_000, null),
    "inferred-mismatch",
  );
  const relZh = deriveRelativeTemporalWindow("6小时前", ref);
  assert.equal(relZh.precision, "relative");
  const relInvalid = deriveRelativeTemporalWindow("sometime last spring", ref);
  assert.equal(relInvalid.precision, "unknown");
  assert.equal(createDateOnlyPublicationWindow("not-a-date"), null);
});

test("temporal helpers distinguish calendar-day phrases from rolling durations, honor source timezone offsets, avoid false precision on unknown timezone, and reject impossible calendar dates", async () => {
  const {
    createDateOnlyPublicationWindow,
    deriveRelativeTemporalWindow,
    evaluatePublicationWindow,
  } = await import("@workspace/core");

  // Impossible calendar dates MUST be rejected (not rolled over by Date.parse)!
  assert.equal(createDateOnlyPublicationWindow("2026-02-30"), null);
  assert.equal(createDateOnlyPublicationWindow("2026-02-29"), null); // 2026 is not a leap year
  assert.equal(createDateOnlyPublicationWindow("2026-04-31"), null);
  assert.equal(createDateOnlyPublicationWindow("2026-13-01"), null);
  assert.ok(createDateOnlyPublicationWindow("2024-02-29")); // 2024 is a leap year

  // Fixed reference instant: 2026-06-02T01:00:00Z (which is 2026-06-02 09:00+08:00 and 2026-06-01 21:00-04:00)
  const ref = Date.parse("2026-06-02T01:00:00Z");

  // 1. Known UTC+8 timezone: "今天" is [2026-06-01T16:00:00Z, 2026-06-02T01:00:00Z]
  const todayUtc8 = deriveRelativeTemporalWindow("今天", ref, {
    timeZoneOffset: "+08:00",
  });
  assert.equal(todayUtc8.precision, "relative");
  assert.equal(todayUtc8.earliest, "2026-06-01T16:00:00.000Z");
  assert.equal(todayUtc8.latest, "2026-06-02T01:00:00.000Z");
  assert.equal(todayUtc8.originalText, "今天");

  // Known UTC+8 timezone: "昨天" is [2026-05-31T16:00:00Z, 2026-06-01T15:59:59.999Z]
  const yesterdayUtc8 = deriveRelativeTemporalWindow("昨天", ref, {
    timeZoneOffset: "+08:00",
  });
  assert.equal(yesterdayUtc8.precision, "relative");
  assert.equal(yesterdayUtc8.earliest, "2026-05-31T16:00:00.000Z");
  assert.equal(yesterdayUtc8.latest, "2026-06-01T15:59:59.999Z");

  // Known UTC-4 timezone: ref is 2026-06-01 21:00-04:00, so "yesterday" is 2026-05-31 in UTC-4
  const yesterdayUtcMinus4 = deriveRelativeTemporalWindow("yesterday", ref, {
    timeZoneOffset: "-04:00",
  });
  assert.equal(yesterdayUtcMinus4.precision, "relative");
  assert.equal(yesterdayUtcMinus4.earliest, "2026-05-31T04:00:00.000Z");
  assert.equal(yesterdayUtcMinus4.latest, "2026-06-01T03:59:59.999Z");

  // 2. Unknown source timezone for "yesterday" / "昨天" MUST NOT produce false rolling [ref-48h, ref-24h] precision!
  //    Across Earth timezones, "yesterday" spans [ref-48h, ref], so against --since 24h it is uncertain ("unknown"), NOT excluded!
  const yesterdayUnknownTz = deriveRelativeTemporalWindow("yesterday", ref);
  assert.equal(yesterdayUnknownTz.precision, "approximate");
  assert.equal(
    yesterdayUnknownTz.earliest,
    new Date(ref - 48 * 3600_000).toISOString(),
  );
  assert.equal(yesterdayUnknownTz.latest, new Date(ref).toISOString());
  assert.equal(
    evaluatePublicationWindow(
      yesterdayUnknownTz,
      "inferred",
      ref - 24 * 3600_000,
      null,
    ),
    "unknown",
  );
  // Against --since 48h, [ref-48h, ref] is completely inside -> inferred-match!
  assert.equal(
    evaluatePublicationWindow(
      yesterdayUnknownTz,
      "inferred",
      ref - 48 * 3600_000,
      null,
    ),
    "inferred-match",
  );

  // 3. Rolling durations remain rolling intervals regardless of timezone:
  const justPosted = deriveRelativeTemporalWindow("just posted", ref);
  assert.equal(justPosted.precision, "relative");
  assert.equal(justPosted.earliest, new Date(ref - 3600_000).toISOString());
  assert.equal(justPosted.latest, new Date(ref).toISOString());

  const justPostedZh = deriveRelativeTemporalWindow("刚刚", ref);
  assert.equal(justPostedZh.precision, "relative");
  assert.equal(justPostedZh.earliest, new Date(ref - 3600_000).toISOString());

  const twoDaysAgo = deriveRelativeTemporalWindow("2 days ago", ref);
  assert.equal(twoDaysAgo.precision, "relative");
  assert.equal(
    twoDaysAgo.earliest,
    new Date(ref - 72 * 3600_000).toISOString(),
  );
  assert.equal(twoDaysAgo.latest, new Date(ref - 48 * 3600_000).toISOString());

  const twoDaysAgoZh = deriveRelativeTemporalWindow("2天前", ref);
  assert.equal(twoDaysAgoZh.precision, "relative");
  assert.equal(twoDaysAgoZh.earliest, twoDaysAgo.earliest);
  assert.equal(twoDaysAgoZh.latest, twoDaysAgo.latest);
});

test("geographic normalization maps jurisdiction aliases without collapsing distinct territories", async () => {
  const { normalizeCountryCode, evaluateGeoOutcome } =
    await import("@workspace/core");
  for (const alias of ["CN", "China", "Mainland China", "中国大陆"]) {
    assert.equal(normalizeCountryCode(alias), "CN");
  }
  assert.equal(normalizeCountryCode("Hong Kong"), "HK");
  assert.equal(normalizeCountryCode("Taiwan"), "TW");
  assert.notEqual(normalizeCountryCode("HK"), normalizeCountryCode("CN"));
  assert.notEqual(normalizeCountryCode("TW"), normalizeCountryCode("CN"));
  assert.equal(normalizeCountryCode("UK"), "UK");

  // Worldwide excluding China excludes CN while matching DE.
  const excludedJob = {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except China"],
    },
  };
  assert.equal(evaluateGeoOutcome(["CN"], excludedJob), "mismatch");
  assert.equal(evaluateGeoOutcome(["中国大陆"], excludedJob), "mismatch");
  assert.equal(evaluateGeoOutcome(["DE"], excludedJob), "match");

  // APAC is uncertain for CN, mismatch for US, match for APAC.
  const apacJob = { geoRestrictions: ["APAC"], geoEligibility: undefined };
  assert.equal(evaluateGeoOutcome(["CN"], apacJob), "uncertain");
  assert.equal(evaluateGeoOutcome(["US"], apacJob), "mismatch");
  assert.equal(evaluateGeoOutcome(["APAC"], apacJob), "match");
});

test("technical-symbol-aware keyword matcher avoids substring false positives and handles C++, C#, Go, Next.js, and Chinese", async () => {
  const { matchesKeyword } = await import("@workspace/core");
  assert.equal(matchesKeyword("building services in go and c++", "Go"), true);
  assert.equal(matchesKeyword("building services in golang", "Go"), true);
  assert.equal(matchesKeyword("building services in c++ and c#", "C++"), true);
  assert.equal(matchesKeyword("building services in c++ and c#", "C#"), true);
  assert.equal(
    matchesKeyword("experience with nextjs and nodejs", "Next.js"),
    true,
  );
  assert.equal(
    matchesKeyword("experience with nextjs and nodejs", "Node.js"),
    true,
  );
  assert.equal(matchesKeyword("招聘高级前端工程师", "前端"), true);
  // False-positive guards:
  assert.equal(matchesKeyword("google cloud going forward", "Go"), false);
  assert.equal(matchesKeyword("javascript developer", "Java"), false);
  assert.equal(matchesKeyword("css and html", "C"), false);
});

test("resource bounds reject oversized queries/arrays/weights and enforceExecutionPolicyBounds clamps hosted policies", async () => {
  const { enforceExecutionPolicyBounds, HOSTED_EXECUTION_BOUNDS } =
    await import("@workspace/core");
  assert.equal(
    searchRequestSchema.safeParse({ query: "a".repeat(513) }).success,
    false,
  );
  assert.equal(
    searchRequestSchema.safeParse({
      query: "dev",
      filters: {
        includeKeywords: Array.from({ length: 26 }, (_, i) => `k${i}`),
      },
    }).success,
    false,
  );
  assert.equal(
    searchRequestSchema.safeParse({
      query: "dev",
      preferences: { weights: { skills: 1_000_001 } },
    }).success,
    false,
  );
  assert.equal(
    executionPolicySchema.safeParse({ concurrency: 33 }).success,
    false,
  );
  assert.equal(executionPolicySchema.safeParse({ retries: 6 }).success, false);

  const localPolicy = executionPolicySchema.parse({
    concurrency: 20,
    maxResults: 250,
    maxCandidates: 2000,
    providerPageSize: 100,
    requestBudget: 20,
    totalRequestBudget: 100,
    retries: 4,
    timeoutMs: 30_000,
    deadlineMs: 120_000,
    providerBudgets: { exa: 15 },
  });
  const clamped = enforceExecutionPolicyBounds(
    localPolicy,
    HOSTED_EXECUTION_BOUNDS,
  );
  assert.equal(clamped.concurrency, HOSTED_EXECUTION_BOUNDS.maxConcurrency);
  assert.equal(clamped.maxResults, HOSTED_EXECUTION_BOUNDS.maxResults);
  assert.equal(clamped.maxCandidates, HOSTED_EXECUTION_BOUNDS.maxCandidates);
  assert.equal(clamped.requestBudget, HOSTED_EXECUTION_BOUNDS.maxRequestBudget);
  assert.equal(
    clamped.providerBudgets.exa,
    HOSTED_EXECUTION_BOUNDS.maxRequestBudget,
  );
  assert.equal(
    clamped.totalRequestBudget,
    HOSTED_EXECUTION_BOUNDS.maxTotalRequestBudget,
  );
});

test("validateProviderExecutionPlan enforces bounded unit counts, unique IDs, and schema safety", () => {
  const valid = validateProviderExecutionPlan({
    strategy: "per-scope",
    groups: ["alpha", "beta", "alpha"],
    units: [
      {
        id: "alpha:0",
        group: "alpha",
        priority: 0,
        query: { text: "Rust", filters: {} },
      },
      {
        id: "beta:0",
        group: "beta",
        priority: 0,
        query: { text: "Rust", filters: {} },
      },
    ],
  });
  assert.equal(valid.units.length, 2);
  assert.deepEqual(valid.groups, ["alpha", "beta"]);

  // Rejects empty units, duplicate IDs, oversized unit counts, and excess maxUnits.
  assert.throws(() => validateProviderExecutionPlan({ units: [] }));
  assert.throws(() =>
    validateProviderExecutionPlan({
      units: [
        { id: "dup", query: { text: "Rust", filters: {} } },
        { id: "dup", query: { text: "Rust", filters: {} } },
      ],
    }),
  );
  assert.throws(() =>
    validateProviderExecutionPlan(
      {
        units: [
          { id: "a", query: { text: "Rust", filters: {} } },
          { id: "b", query: { text: "Rust", filters: {} } },
        ],
      },
      1,
    ),
  );
  assert.throws(() =>
    validateProviderExecutionPlan({
      units: Array.from(
        { length: EXECUTION_LIMITS.maxPlannedUnitsPerProvider + 1 },
        (_, i) => ({
          id: `u:${i}`,
          query: { text: "Rust", filters: {} },
        }),
      ),
    }),
  );
});
