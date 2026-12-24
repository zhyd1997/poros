import assert from "node:assert/strict";
import test from "node:test";
import {
  EXECUTION_LIMITS,
  executionPolicySchema,
  searchRequestSchema,
  validateProviderExecutionPlan,
} from "@workspace/core";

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
