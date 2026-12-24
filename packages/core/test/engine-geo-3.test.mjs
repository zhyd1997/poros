import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run } from "./engine-helpers.mjs";

test("geographic merging handles country aliases, structured-only, legacy-only, mixed observations, unknown regional eligibility, and same-source duplicates", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/8803";

  // 1. Equivalent country aliases ("Mainland China" + "中国大陆") reconcile cleanly to CN.
  const aliasA = job("a", "al-1", {
    geoRestrictions: ["Mainland China"],
    sources: [
      {
        provider: "a",
        postingId: "al-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const aliasB = job("b", "al-2", {
    geoRestrictions: ["中国大陆"],
    sources: [
      {
        provider: "b",
        postingId: "al-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const aliasRes = await run(
    setup({ a: () => page([aliasA]), b: () => page([aliasB]) }),
    ["a", "b"],
  );
  assert.deepEqual(aliasRes.opportunities[0].job.geoRestrictions, ["CN"]);
  assert.equal(
    aliasRes.opportunities[0].job.fieldStates.geoRestrictions,
    "confirmed",
  );

  // 2. Structured-only (geoRestrictions: null) + Legacy-only (geoEligibility: undefined) mixed merge:
  const structuredOnly = job("a", "mx-1", {
    geoRestrictions: null,
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except China"],
    },
    sources: [
      {
        provider: "a",
        postingId: "mx-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const legacyOnly = job("b", "mx-2", {
    geoRestrictions: ["Worldwide"],
    sources: [
      {
        provider: "b",
        postingId: "mx-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const mixedRes = await run(
    setup({ a: () => page([structuredOnly]), b: () => page([legacyOnly]) }),
    ["a", "b"],
  );
  assert.deepEqual(
    mixedRes.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
  assert.deepEqual(mixedRes.opportunities[0].job.geoRestrictions, [
    "Worldwide (except CN)",
  ]);

  // 3. Structured-only single record stays consistent and filters CN out.
  const structOnlyEng = setup({ a: () => page([structuredOnly]) });
  const structOnlyAll = await run(structOnlyEng, ["a"]);
  assert.deepEqual(structOnlyAll.opportunities[0].job.geoRestrictions, [
    "Worldwide (except CN)",
  ]);
  assert.equal(
    (
      await run(
        structOnlyEng,
        ["a"],
        {},
        { geoRestrictions: ["CN"], unknownPolicy: "strict" },
      )
    ).opportunities.length,
    0,
  );

  // 4. Legacy-only with inline exclusion reconciles with legacy Worldwide.
  const legA = job("a", "lg-1", {
    geoRestrictions: ["Worldwide"],
    sources: [
      {
        provider: "a",
        postingId: "lg-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const legB = job("b", "lg-2", {
    geoRestrictions: ["Worldwide (except China)"],
    sources: [
      {
        provider: "b",
        postingId: "lg-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const legEng = setup({ a: () => page([legA]), b: () => page([legB]) });
  assert.equal(
    (
      await run(
        legEng,
        ["a", "b"],
        {},
        { geoRestrictions: ["CN"], unknownPolicy: "strict" },
      )
    ).opportunities.length,
    0,
  );

  // 5. Unknown regional eligibility (APAC aliases) stays uncertain for CN, never collapses.
  const apacA = job("a", "ap-1", {
    geoRestrictions: ["Asia-Pacific"],
    sources: [
      {
        provider: "a",
        postingId: "ap-1",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const apacB = job("b", "ap-2", {
    geoRestrictions: ["亚太"],
    sources: [
      {
        provider: "b",
        postingId: "ap-2",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const apacEng = setup({ a: () => page([apacA]), b: () => page([apacB]) });
  const apacStrictCn = await run(
    apacEng,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "strict" },
  );
  assert.equal(apacStrictCn.opportunities.length, 0);
  const apacIncCn = await run(
    apacEng,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "include" },
  );
  assert.equal(apacIncCn.opportunities.length, 1);
  assert.equal(apacIncCn.opportunities[0].matchStatus, "uncertain");

  // 6. Multiple observations from the same source with same postingId reconcile deterministically.
  const sameSrc1 = job("a", "dup-1", {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
  });
  const sameSrc2 = job("a", "dup-1", {
    geoRestrictions: ["Worldwide (except CN)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except CN"],
    },
  });
  const sameSrcRes = await run(setup({ a: () => page([sameSrc1, sameSrc2]) }), [
    "a",
  ]);
  assert.equal(sameSrcRes.metadata.counts.unique, 1);
  assert.deepEqual(
    sameSrcRes.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
});
