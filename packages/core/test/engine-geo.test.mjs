import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run } from "./engine-helpers.mjs";

test("structured geographic eligibility merging preserves exclusions deterministically regardless of order", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/8801";
  const withoutExclusion = job("a", "geo-a", {
    title: "Remote Engineer",
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
    sources: [
      {
        provider: "a",
        postingId: "geo-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const withCnExclusion = job("b", "geo-b", {
    title: "Remote Engineer",
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except China"],
    },
    sources: [
      {
        provider: "b",
        postingId: "geo-b",
        url: "https://job-boards.greenhouse.io/acme/jobs/8801",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });

  // Order 1: a then b
  const engineAB = setup({
    a: () => page([withoutExclusion]),
    b: () => page([withCnExclusion]),
  });
  // Order 2: b then a (swap provider IDs so record sort order reverses)
  const engineBA = setup({
    a: () =>
      page([
        {
          ...withCnExclusion,
          sources: [{ ...withCnExclusion.sources[0], provider: "a" }],
        },
      ]),
    b: () =>
      page([
        {
          ...withoutExclusion,
          sources: [{ ...withoutExclusion.sources[0], provider: "b" }],
        },
      ]),
  });

  const mergedAB = await run(engineAB, ["a", "b"]);
  const mergedBA = await run(engineBA, ["a", "b"]);
  assert.equal(mergedAB.opportunities.length, 1);
  assert.deepEqual(
    mergedAB.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
  assert.deepEqual(
    mergedBA.opportunities[0].job.geoEligibility.excludedCountries,
    ["CN"],
  );
  assert.equal(
    mergedAB.opportunities[0].job.fieldStates.geoRestrictions,
    "confirmed",
  );
  assert.match(mergedAB.opportunities[0].job.geoRestrictions.join(" "), /CN/);

  // Mainland China MUST NOT be classified as eligible!
  const cnStrict = await run(
    engineAB,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "strict" },
  );
  assert.equal(cnStrict.opportunities.length, 0);
  // Germany remains eligible.
  const deStrict = await run(
    engineAB,
    ["a", "b"],
    {},
    { geoRestrictions: ["DE"], unknownPolicy: "strict" },
  );
  assert.equal(deStrict.opportunities.length, 1);
  assert.equal(deStrict.opportunities[0].matchStatus, "confirmed");
});

test("geographic merging distinguishes missing exclusions from confirmed-no-exclusions, never promotes inferred exclusions, and preserves conflicts", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/8802";

  // 1. Confirmed Worldwide (unspecified exclusions) + Inferred Worldwide (except CN):
  //    Must preserve CN exclusion AND NOT promote inferred exclusion to confirmed!
  const confirmedWw = job("a", "ci-a", {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      originalWording: ["Worldwide"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
    sources: [
      {
        provider: "a",
        postingId: "ci-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const inferredExcl = job("b", "ci-b", {
    geoRestrictions: ["Worldwide (except CN)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except Mainland China"],
    },
    fieldStates: { geoRestrictions: "inferred" },
    sources: [
      {
        provider: "b",
        postingId: "ci-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng1 = setup({
    a: () => page([confirmedWw]),
    b: () => page([inferredExcl]),
  });
  const res1 = await run(eng1, ["a", "b"]);
  assert.deepEqual(res1.opportunities[0].job.geoEligibility.excludedCountries, [
    "CN",
  ]);
  assert.equal(
    res1.opportunities[0].job.fieldStates.geoRestrictions,
    "inferred",
  );
  assert.equal(
    (
      await run(
        eng1,
        ["a", "b"],
        {},
        { geoRestrictions: ["CN"], unknownPolicy: "strict" },
      )
    ).opportunities.length,
    0,
  );
  const cnInclude = await run(
    eng1,
    ["a", "b"],
    {},
    { geoRestrictions: ["CN"], unknownPolicy: "include" },
  );
  assert.equal(cnInclude.opportunities.length, 1);
  assert.equal(cnInclude.opportunities[0].matchStatus, "uncertain");

  // 2. Explicitly confirmed absence of exclusions vs explicit exclusion -> conflicting!
  const confirmedNoExcl = job("a", "ne-a", {
    geoRestrictions: ["Worldwide"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: [],
      exclusionsConfirmed: true,
      originalWording: ["Worldwide with no country exclusions"],
    },
    fieldStates: { geoRestrictions: "confirmed" },
    sources: [
      {
        provider: "a",
        postingId: "ne-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng2 = setup({
    a: () => page([confirmedNoExcl]),
    b: () =>
      page([
        {
          ...inferredExcl,
          fieldStates: { geoRestrictions: "confirmed" },
        },
      ]),
  });
  const res2 = await run(eng2, ["a", "b"]);
  assert.equal(res2.opportunities[0].job.geoRestrictions, null);
  assert.equal(res2.opportunities[0].job.geoEligibility, undefined);
  assert.equal(
    res2.opportunities[0].job.fieldStates.geoRestrictions,
    "conflicting",
  );

  // 3. Different non-empty exclusions (CN vs RU) must NOT be silently unioned -> conflicting!
  const exclCn = job("a", "ex-a", {
    geoRestrictions: ["Worldwide (except CN)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["CN"],
      originalWording: ["Worldwide except CN"],
    },
    sources: [
      {
        provider: "a",
        postingId: "ex-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const exclRu = job("b", "ex-b", {
    geoRestrictions: ["Worldwide (except RU)"],
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      allowedRegions: [],
      excludedCountries: ["RU"],
      originalWording: ["Worldwide except RU"],
    },
    sources: [
      {
        provider: "b",
        postingId: "ex-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng3 = setup({ a: () => page([exclCn]), b: () => page([exclRu]) });
  const res3 = await run(eng3, ["a", "b"]);
  assert.equal(res3.opportunities[0].job.geoRestrictions, null);
  assert.equal(res3.opportunities[0].job.geoEligibility, undefined);
  assert.equal(
    res3.opportunities[0].job.fieldStates.geoRestrictions,
    "conflicting",
  );

  // 4. Different allowed countries (US vs US+CA) must NOT be unioned -> conflicting!
  const usOnly = job("a", "al-a", {
    geoRestrictions: ["US"],
    sources: [
      {
        provider: "a",
        postingId: "al-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const usCa = job("b", "al-b", {
    geoRestrictions: ["US", "CA"],
    sources: [
      {
        provider: "b",
        postingId: "al-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const eng4 = setup({ a: () => page([usOnly]), b: () => page([usCa]) });
  const res4 = await run(eng4, ["a", "b"]);
  assert.equal(res4.opportunities[0].job.geoRestrictions, null);
  assert.equal(
    res4.opportunities[0].job.fieldStates.geoRestrictions,
    "conflicting",
  );
});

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
