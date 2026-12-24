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
