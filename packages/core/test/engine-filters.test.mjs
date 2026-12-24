import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run, manualClock } from "./engine-helpers.mjs";

test("hard filters and equal-weight explanations use the reference instant", async () => {
  const time = manualClock();
  const a = job("a", "1", { language: "en" });
  const b = job("a", "2", {
    language: "en",
    requiredSkills: null,
    timezones: ["America/New_York"],
  });
  const engine = setup({ a: () => page([b, a, job("a", "3")]) }, time);
  const result = await run(
    engine,
    ["a"],
    { maxResults: 1 },
    {
      language: "en",
      employmentTypes: ["contract"],
      locations: ["london"],
      publishedFrom: "2026-05-31T20:00:00-04:00",
      includeKeywords: ["react"],
      excludeKeywords: ["unpaid"],
    },
    {
      mode: "replace",
      skills: ["TypeScript", "Rust"],
      preferRecent: true,
      timezones: ["Europe/London"],
    },
  );
  assert.deepEqual(result.metadata.counts, {
    retrieved: 3,
    valid: 3,
    unique: 3,
    filteredOut: 1,
    returned: 1,
  });
  const [top] = result.opportunities;
  assert.equal(top.job.sources[0].postingId, "1");
  assert.deepEqual(
    top.contributions.map((c) => c.score),
    [0.5, 1, 1 - 1 / 30],
  );
});

test("unknownPolicy distinguishes confirmed matches from uncertain candidates and never confuses remote with worldwide or APAC with Mainland China", async () => {
  const confirmedWorldwide = job("a", "1", {
    remoteEligible: true,
    geoRestrictions: ["Worldwide"],
    visaSponsorship: true,
  });
  const apacOnly = job("a", "2", {
    remoteEligible: true,
    geoRestrictions: ["APAC"],
    visaSponsorship: null,
  });
  const remoteUnknownGeo = job("a", "3", {
    remoteEligible: true,
    geoRestrictions: null,
    visaSponsorship: null,
  });
  const usOnly = job("a", "4", {
    remoteEligible: true,
    geoRestrictions: ["US"],
    visaSponsorship: false,
  });
  const inferredRemote = job("a", "5", {
    remoteEligible: true,
    geoRestrictions: ["CN"],
    visaSponsorship: true,
    fieldStates: { geoRestrictions: "inferred", remoteEligible: "inferred" },
  });
  const engine = setup({
    a: () =>
      page([
        confirmedWorldwide,
        apacOnly,
        remoteUnknownGeo,
        usOnly,
        inferredRemote,
      ]),
  });
  const strict = await run(
    engine,
    ["a"],
    {},
    { remote: true, geoRestrictions: ["CN"], unknownPolicy: "strict" },
  );
  // APAC does NOT match CN; unknown geo fails strict; US-only fails; worldwide & inferred CN pass.
  assert.deepEqual(
    strict.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
      o.uncertainFields ?? [],
    ]),
    [
      ["1", "confirmed", []],
      ["5", "uncertain", ["remote", "geoRestrictions"]],
    ],
  );
  const inclusive = await run(
    engine,
    ["a"],
    {},
    {
      remote: true,
      geoRestrictions: ["CN"],
      visaSponsorship: true,
      unknownPolicy: "include",
    },
  );
  // Confirmed worldwide ranks first; explicit contradicting US-only is excluded;
  // APAC is uncertain regional eligibility for CN (excluded under strict, retained as uncertain under include).
  assert.deepEqual(
    inclusive.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
      o.uncertainFields ?? [],
    ]),
    [
      ["1", "confirmed", []],
      ["2", "uncertain", ["visaSponsorship", "geoRestrictions"]],
      ["3", "uncertain", ["visaSponsorship", "geoRestrictions"]],
      ["5", "uncertain", ["remote", "geoRestrictions"]],
    ],
  );
});

test("unified 6-state filter evaluation enforces strict, confirmed-only, and include policies consistently", async () => {
  const confirmedMatch = job("a", "confirmed-match", {
    remoteEligible: true,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const confirmedMismatch = job("a", "confirmed-mismatch", {
    remoteEligible: false,
    fieldStates: { remoteEligible: "confirmed" },
  });
  const inferredMatch = job("a", "inferred-match", {
    remoteEligible: true,
    fieldStates: { remoteEligible: "inferred" },
  });
  const inferredMismatch = job("a", "inferred-mismatch", {
    remoteEligible: false,
    fieldStates: { remoteEligible: "inferred" },
  });
  const unknownRemote = job("a", "unknown", {
    remoteEligible: null,
  });
  const conflictingRemote = job("a", "conflicting", {
    remoteEligible: null,
    fieldStates: { remoteEligible: "conflicting" },
  });
  const explicitUnknownWithValue = job("a", "explicit-unknown", {
    remoteEligible: true,
    fieldStates: { remoteEligible: "unknown" },
  });

  const engine = setup({
    a: () =>
      page([
        confirmedMatch,
        confirmedMismatch,
        inferredMatch,
        inferredMismatch,
        unknownRemote,
        conflictingRemote,
        explicitUnknownWithValue,
      ]),
  });

  const strict = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "strict" },
  );
  assert.deepEqual(
    strict.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [
      ["confirmed-match", "confirmed"],
      ["inferred-match", "uncertain"],
    ],
  );

  const confirmedOnly = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "confirmed-only" },
  );
  assert.deepEqual(
    confirmedOnly.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [["confirmed-match", "confirmed"]],
  );

  const inclusive = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "include" },
  );
  const inclusiveIds = inclusive.opportunities
    .map((o) => o.job.sources[0].postingId)
    .sort();
  assert.deepEqual(inclusiveIds, [
    "confirmed-match",
    "conflicting",
    "explicit-unknown",
    "inferred-match",
    "inferred-mismatch",
    "unknown",
  ]);
  // Confirmed mismatch must still be excluded even under include.
  assert.ok(!inclusiveIds.includes("confirmed-mismatch"));
  // Explicit unknown value must never be reported as confirmed.
  const explicitEntry = inclusive.opportunities.find(
    (o) => o.job.sources[0].postingId === "explicit-unknown",
  );
  assert.equal(explicitEntry.matchStatus, "uncertain");
  assert.deepEqual(explicitEntry.uncertainFields, ["remote"]);
});

test("filter pushdown withholds upstream filters under unknownPolicy=include so uncertain candidates survive", async () => {
  const seenFilters = [];
  const engine = setup({
    a: (q) => {
      seenFilters.push(q.filters);
      const rows = [
        job("a", "known-remote", { remoteEligible: true }),
        job("a", "unknown-remote", { remoteEligible: null }),
      ];
      // Simulate upstream API dropping unknown-remote when remote=true is pushed down.
      return page(
        q.filters.remote === true
          ? rows.filter((r) => r.remoteEligible === true)
          : rows,
      );
    },
  });

  const inclusive = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "include" },
  );
  assert.deepEqual(seenFilters[0], {});
  assert.equal(inclusive.opportunities.length, 2);
  assert.equal(
    inclusive.opportunities.find(
      (o) => o.job.sources[0].postingId === "unknown-remote",
    ).matchStatus,
    "uncertain",
  );

  const strict = await run(
    engine,
    ["a"],
    {},
    { remote: true, unknownPolicy: "strict" },
  );
  assert.deepEqual(seenFilters[1], { remote: true });
  assert.equal(strict.opportunities.length, 1);
});

test("temporal interval filtering handles 24h/48h boundaries, date-only overlap, relative dates, timezone offsets, and never substitutes updatedAt", async () => {
  // Reference time: 2026-06-02T12:00:00Z
  const time = {
    ...manualClock(),
    now: () => Date.parse("2026-06-02T12:00:00Z"),
  };
  const exactWithin24h = job("a", "exact-tz", {
    // 2026-06-01T14:00:00-04:00 === 2026-06-01T18:00:00Z (18h ago)
    publishedAt: "2026-06-01T14:00:00-04:00",
  });
  const dateOnlyBoundary48h = job("a", "date-only-overlap", {
    // Date-only 2026-05-31 covers [2026-05-31T00:00:00Z .. 2026-05-31T23:59:59.999Z],
    // which overlaps 48h cutoff (2026-05-31T12:00:00Z) without proving inclusion!
    publishedAt: "2026-05-31T00:00:00Z",
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-05-31T00:00:00Z",
      latest: "2026-05-31T23:59:59.999Z",
      originalText: "2026-05-31",
    },
  });
  const relativeWithin24h = job("a", "relative-14h", {
    publishedAt: null,
    sources: [
      {
        provider: "a",
        postingId: "relative-14h",
        url: "https://example.org/jobs/relative-14h",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          {
            field: "relative_posted_at",
            excerpt: "14 hours ago",
            status: "inferred",
          },
        ],
      },
    ],
  });
  const updatedOnlyNoPublished = job("a", "updated-only", {
    publishedAt: null,
    updatedAt: "2026-06-02T11:00:00Z",
  });
  const conflictingPublished = job("a", "conflicting-date", {
    publishedAt: null,
    fieldStates: { publishedAt: "conflicting" },
  });

  const engine = setup(
    {
      a: () =>
        page([
          exactWithin24h,
          dateOnlyBoundary48h,
          relativeWithin24h,
          updatedOnlyNoPublished,
          conflictingPublished,
        ]),
    },
    time,
  );

  // Strict --since 48h (publishedFrom = 2026-05-31T12:00:00Z):
  // exact-tz (confirmed) and relative-14h (inferred-match) pass;
  // date-only-overlap (boundary uncertain), updated-only (unknown), conflicting-date fail.
  const strict48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "strict" },
  );
  assert.deepEqual(
    strict48h.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [
      ["exact-tz", "confirmed"],
      ["relative-14h", "uncertain"],
    ],
  );

  // Confirmed-only --since 48h accepts ONLY exact-tz!
  const confirmed48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "confirmed-only" },
  );
  assert.deepEqual(
    confirmed48h.opportunities.map((o) => o.job.sources[0].postingId),
    ["exact-tz"],
  );

  // Include --since 48h retains date-only-overlap, updated-only, and conflicting-date as uncertain!
  const inclusive48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "include" },
  );
  assert.equal(inclusive48h.opportunities.length, 5);
  const overlapEntry = inclusive48h.opportunities.find(
    (o) => o.job.sources[0].postingId === "date-only-overlap",
  );
  assert.equal(overlapEntry.matchStatus, "uncertain");
  assert.deepEqual(overlapEntry.uncertainFields, ["publishedAt"]);
});

test("keyword filtering uses technical boundaries and internal searchable content without false positives", async () => {
  const { attachSearchableContent } = await import("@workspace/core");
  const realGo = job("a", "go-role", {
    title: "Backend Engineer",
    excerpt: "Short summary only.",
    requiredSkills: null,
  });
  attachSearchableContent(
    realGo,
    "Short summary only. " + "x ".repeat(1200) + "Core stack: Golang and C++.",
  );
  const falseGo = job("a", "google-role", {
    title: "Google Cloud Operations",
    excerpt: "Going forward we use JavaScript and CSS.",
    requiredSkills: null,
  });

  const engine = setup({ a: () => page([realGo, falseGo]) });
  const res = await run(
    engine,
    ["a"],
    {},
    { includeKeywords: ["Go", "C++"], excludeKeywords: ["Java"] },
  );
  assert.deepEqual(
    res.opportunities.map((o) => o.job.sources[0].postingId),
    ["go-role"],
  );
  // Raw internal searchable text must never leak into serialized JSON output.
  assert.ok(!JSON.stringify(res).includes("Core stack: Golang"));
});
