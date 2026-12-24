import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run } from "./engine-helpers.mjs";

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
