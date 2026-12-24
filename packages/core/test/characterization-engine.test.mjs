import assert from "node:assert/strict";
import test from "node:test";
import * as core from "@workspace/core";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  emptyUsage,
  createVirtualClock,
  makeOpportunity,
} from "./characterization-engine-helpers.mjs";

test("characterization: @workspace/core public export surface remains backward compatible", () => {
  const expectedExports = [
    "EXECUTION_LIMITS",
    "HOSTED_EXECUTION_BOUNDS",
    "ProviderRegistry",
    "ProviderRegistryError",
    "SearchEngine",
    "analyzeSourceCorroboration",
    "attachSearchableContent",
    "canonicalPostingUrl",
    "classifyTemporalStatus",
    "createDateOnlyPublicationWindow",
    "createDirectProviderExecutor",
    "createExactPublicationWindow",
    "createExecutorBackedProvider",
    "deduplicateJobs",
    "deriveRelativeTemporalWindow",
    "describeProviderFilterCapabilities",
    "employmentType",
    "enforceExecutionPolicyBounds",
    "evaluateGeoOutcome",
    "evaluatePublicationWindow",
    "executionPolicySchema",
    "executionProfileSchema",
    "executionProfiles",
    "fieldStateSchema",
    "filterCapabilityModeSchema",
    "filterSchema",
    "geoEligibilitySchema",
    "getSearchableContent",
    "hasMeaningfulGeoEligibility",
    "isValidIsoCalendarDate",
    "jobOpportunitySchema",
    "listingAvailabilitySchema",
    "llmSelectionSchema",
    "matchesKeyword",
    "normalizeCountryCode",
    "normalizeRegionCode",
    "parseTimeZoneOffsetMinutes",
    "planFilterPushdown",
    "publicationWindowSchema",
    "rankingCriterionSchema",
    "rankingModeSchema",
    "rankingWeightsSchema",
    "reconcileGeoEligibility",
    "reconcilePublicationTemporal",
    "resolveJobPublicationWindow",
    "searchRequestSchema",
    "supportedFilters",
    "temporalPrecisionSchema",
    "temporalStatusSchema",
    "unknownPolicySchema",
    "upstreamFilterKeySchema",
    "validateProviderExecutionPlan",
  ];

  assert.deepEqual(Object.keys(core).sort(), expectedExports);
});

test("characterization: plain collect handles non-paginating nextCursor, repeated cursor, and mid-page candidate-limit truncation", async () => {
  const clock = createVirtualClock();
  const registry = new ProviderRegistry();

  registry.register({
    id: "no-page",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [makeOpportunity("no-page", "1")],
        nextCursor: "unexpected-cursor",
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  registry.register({
    id: "loop-page",
    capabilities: { pagination: true, filters: [] },
    async searchPage(_q, { cursor }) {
      return {
        opportunities: [makeOpportunity("loop-page", cursor ?? "p1")],
        nextCursor: "same-cursor",
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  registry.register({
    id: "big-page",
    capabilities: { pagination: true, filters: [] },
    async searchPage() {
      return {
        opportunities: [
          makeOpportunity("big-page", "10"),
          makeOpportunity("big-page", "11"),
          makeOpportunity("big-page", "12"),
          makeOpportunity("big-page", "13"),
        ],
        nextCursor: "next-page",
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  const engine = new SearchEngine(registry, clock);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["no-page", "loop-page", "big-page"],
      policy: {
        maxResults: 2,
        maxCandidates: 10,
        maxCandidatesPerProvider: 3,
        requestBudget: 5,
      },
    },
  );

  const byId = new Map(res.metadata.providers.map((p) => [p.provider, p]));
  assert.equal(byId.get("no-page").stopReason, "error");
  assert.equal(byId.get("no-page").status, "partial");

  assert.equal(byId.get("loop-page").stopReason, "repeated-cursor");
  assert.equal(byId.get("loop-page").attempts, 2);

  assert.equal(byId.get("big-page").stopReason, "candidate-limit");
  assert.equal(byId.get("big-page").valid, 3);
  assert.equal(byId.get("big-page").retrieved, 4);
  assert.equal(byId.get("big-page").attempts, 1);
  assert.equal(res.metadata.resultLimit.reason, "max-results");
  assert.equal(res.metadata.resultLimit.returnedCount, 2);
});

test("characterization: plain collect accounts usage on invalid schema and thrown exceptions and respects retryable vs non-retryable rate limits", async () => {
  const clock = createVirtualClock();
  const registry = new ProviderRegistry();
  let calls = 0;

  registry.register({
    id: "flaky-plain",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      calls++;
      if (calls === 1) throw new Error("boom");
      return {
        opportunities: [makeOpportunity("flaky-plain", "1")],
        nextCursor: null,
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  registry.register({
    id: "invalid-shape",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return { bad: true };
    },
  });

  registry.register({
    id: "hard-quota",
    capabilities: { pagination: true, filters: [] },
    async searchPage() {
      return {
        opportunities: [makeOpportunity("hard-quota", "1")],
        nextCursor: "c2",
        usage: emptyUsage(),
        errors: [
          {
            provider: "hard-quota",
            code: "rate-limited",
            message: "Quota exhausted",
            retryable: false,
          },
        ],
      };
    },
  });

  const engine = new SearchEngine(registry, clock);
  const promise = engine.search(
    { query: "Engineer" },
    {
      providers: ["flaky-plain", "invalid-shape", "hard-quota"],
      policy: {
        retries: 1,
        retryJitterRatio: 0,
        requestBudget: 3,
        deadlineMs: 5_000,
      },
    },
  );
  await clock.flush();
  const res = await promise;
  const byId = new Map(res.metadata.providers.map((p) => [p.provider, p]));

  assert.equal(byId.get("flaky-plain").attempts, 2);
  assert.equal(byId.get("flaky-plain").usage.requests, 2);
  assert.equal(byId.get("flaky-plain").usage.retries, 1);
  assert.equal(byId.get("flaky-plain").status, "complete");

  assert.equal(byId.get("invalid-shape").status, "failed");
  assert.equal(byId.get("invalid-shape").usage.requests, 1);
  assert.equal(byId.get("invalid-shape").stopReason, "error");

  // Even when a page had opportunities + nextCursor, a rate-limited issue stops pagination cleanly.
  assert.equal(byId.get("hard-quota").attempts, 1);
  assert.equal(byId.get("hard-quota").valid, 1);
  assert.equal(byId.get("hard-quota").status, "partial");
  assert.equal(byId.get("hard-quota").stopReason, "error");
});
