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
