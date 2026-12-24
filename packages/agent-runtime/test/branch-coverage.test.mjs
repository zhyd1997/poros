import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntime,
  computeOpportunityId,
  projectSearchResult,
} from "../dist/index.js";
import { makeFullJob, makeResult } from "./branch-coverage-helpers.mjs";

test("computeOpportunityId handles tracking params, trailing slashes, sourceKey, and title fallback", () => {
  const j1 = makeFullJob({
    applicationUrl:
      "https://JOBS.example.test/role/42/?keep=1&utm_medium=email#x",
  });
  const j2 = makeFullJob({
    applicationUrl: "https://jobs.example.test/role/42?keep=1",
  });
  assert.equal(computeOpportunityId(j1), computeOpportunityId(j2));

  const jFallbackSource = makeFullJob({ applicationUrl: null });
  assert.match(computeOpportunityId(jFallbackSource), /^opp_[0-9a-f]{16}$/);

  const jNoUrl = makeFullJob({ applicationUrl: null, sources: [] });
  assert.match(computeOpportunityId(jNoUrl), /^opp_[0-9a-f]{16}$/);
});

test("projectSearchResult covers undefined, full, standard, and compact projections with rich and sparse fields", () => {
  const base = makeResult();
  assert.equal(projectSearchResult(base, undefined), base);

  const full = projectSearchResult(base, "full");
  assert.equal(full.metadata.projection, "full");
  assert.match(full.opportunities[0].job.id, /^opp_/);

  const standard = projectSearchResult(base, "standard");
  assert.equal(standard.metadata.projection, "standard");
  assert.ok(standard.opportunities[0].job.excerpt.length <= 320);
  assert.ok(standard.opportunities[0].job.sources[0].evidence.length <= 4);

  const compact = projectSearchResult(base, "compact");
  assert.equal(compact.metadata.projection, "compact");
  assert.equal(compact.opportunities[0].job.salary.min, 180000);
  assert.equal(
    compact.opportunities[0].job.geoEligibility.exclusionsConfirmed,
    true,
  );
  assert.equal(compact.opportunities[0].job.sources.length, 6);
  assert.deepEqual(compact.opportunities[0].conflicts, ["locations"]);
  assert.equal(
    compact.opportunities[0].job.fieldStates.publishedAt,
    "confirmed",
  );
  assert.equal(
    compact.opportunities[0].job.fieldStates.remoteEligible,
    undefined,
  );

  // Sparse job (nulls/empty arrays/missing optional fields)
  const sparse = makeResult(
    {
      seniority: undefined,
      language: undefined,
      salary: null,
      publishedWindow: undefined,
      listingAvailability: undefined,
      geoRestrictions: [],
      geoEligibility: undefined,
      visaSponsorship: null,
      timezones: [],
      workingHourOverlap: [],
      fieldStates: undefined,
      excerpt: null,
    },
    { temporalStatus: undefined, uncertainFields: [] },
  );
  const compactSparse = projectSearchResult(sparse, "compact");
  assert.equal(compactSparse.opportunities[0].job.salary, undefined);
  assert.equal(compactSparse.opportunities[0].job.geoEligibility, undefined);
  assert.equal(compactSparse.opportunities[0].conflicts, undefined);
  assert.equal(
    projectSearchResult(sparse, "standard").opportunities[0].job.excerpt,
    null,
  );

  // Worldwide geoEligibility & partial salary
  const partial = makeResult({
    salary: { min: null, max: null, currency: null, period: null },
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      excludedCountries: [],
      allowedRegions: [],
    },
  });
  const compactPartial = projectSearchResult(partial, "compact");
  assert.equal(compactPartial.opportunities[0].job.salary, undefined);
  assert.deepEqual(compactPartial.opportunities[0].job.geoEligibility, {
    worldwide: true,
  });
});

test("AgentRuntime covers fixture search with projection, response byte budget, and validation edge cases", async () => {
  const runtime = new AgentRuntime({
    executionConfig: { mode: "fixture" },
    bounds: { maxResponseBytes: 8_192 },
  });
  const res = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
    response: { projection: "compact", maxResponseBytes: 4_096 },
  });
  assert.equal(res.metadata.projection, "compact");
  assert.equal(res.metadata.status, "complete");

  const validation = await runtime.validateRequest({
    query: "Frontend",
    providers: ["greenhouse"],
    profile: "quick",
    execution: { maxCandidates: 5, maxResults: 10 },
  });
  assert.equal(validation.valid, false);
  assert.ok(validation.issues.length > 0);
});
