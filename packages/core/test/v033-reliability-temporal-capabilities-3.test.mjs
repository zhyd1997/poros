import assert from "node:assert/strict";
import test from "node:test";
import {
  describeProviderFilterCapabilities,
  planFilterPushdown,
} from "../dist/index.js";

test("v0.3.3 Workstream D: filter capability modes distinguish hybrid, conditional-upstream, and local-only", () => {
  const joboCaps = {
    pagination: true,
    filters: [
      "remote",
      "employmentTypes",
      "language",
      "publishedFrom",
      "publishedUntil",
    ],
    inclusiveSafeFilters: ["language"],
  };

  const modes = describeProviderFilterCapabilities(joboCaps);
  assert.equal(modes.language, "hybrid");
  assert.equal(modes.publishedFrom, "conditional-upstream");
  assert.equal(modes.publishedUntil, "conditional-upstream");
  assert.equal(modes.locations, "local-only");
  assert.equal(modes.visaSponsorship, "local-only");

  // Strict unknownPolicy -> publishedFrom pushed upstream (hybrid)
  const strictPlan = planFilterPushdown(
    {
      publishedFrom: "2026-12-05T00:00:00.000Z",
      locations: ["Singapore"],
      unknownPolicy: "strict",
    },
    joboCaps,
  );
  assert.ok(strictPlan.upstream.publishedFrom);
  assert.deepEqual(strictPlan.withheldForRecall, []);
  assert.deepEqual(strictPlan.unsupportedLocalOnly, ["locations"]);
  assert.equal(strictPlan.filterModes.publishedFrom, "hybrid");
  assert.equal(strictPlan.filterModes.locations, "local-only");

  // unknownPolicy: "include" -> publishedFrom withheld for recall, NOT in unsupportedLocalOnly
  const includePlan = planFilterPushdown(
    {
      publishedFrom: "2026-12-05T00:00:00.000Z",
      locations: ["Singapore"],
      unknownPolicy: "include",
    },
    joboCaps,
  );
  assert.equal(includePlan.upstream.publishedFrom, undefined);
  assert.deepEqual(includePlan.withheldForRecall, ["publishedFrom"]);
  assert.deepEqual(includePlan.unsupportedLocalOnly, ["locations"]);
  assert.equal(includePlan.filterModes.publishedFrom, "conditional-upstream");
  // Backward-compatible localOnly still lists all filters evaluated locally
  assert.deepEqual(includePlan.localOnly.sort(), [
    "locations",
    "publishedFrom",
  ]);
});
