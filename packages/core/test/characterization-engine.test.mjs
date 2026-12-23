import assert from "node:assert/strict";
import test from "node:test";
import * as core from "@workspace/core";
import { ProviderRegistry, SearchEngine } from "@workspace/core";

const emptyUsage = () => ({
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
});

function createVirtualClock(
  initialNow = Date.parse("2026-12-10T12:00:00.000Z"),
) {
  let mono = 0;
  let nextId = 1;
  const timers = new Map();
  let randomValue = 0.5;
  return {
    now: () => initialNow + mono,
    monotonic: () => mono,
    random: () => randomValue,
    setRandom(val) {
      randomValue = val;
    },
    schedule(cb, ms) {
      const id = nextId++;
      const at = mono + Math.max(0, ms);
      timers.set(id, { at, cb });
      return () => {
        timers.delete(id);
      };
    },
    async flush(stepLimit = 100) {
      for (let step = 0; step < stepLimit; step++) {
        await new Promise((resolve) => setImmediate(resolve));
        if (timers.size === 0) break;
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        mono = Math.max(mono, entry.at);
        entry.cb();
      }
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function makeOpportunity(provider, id, overrides = {}) {
  return {
    title: overrides.title ?? `Engineer ${id}`,
    company: overrides.company ?? "Acme",
    excerpt: overrides.excerpt ?? `Role ${id}`,
    locations: overrides.locations ?? ["Remote"],
    remoteEligible: overrides.remoteEligible ?? true,
    employmentTypes: overrides.employmentTypes ?? ["full-time"],
    salary: overrides.salary ?? null,
    requiredSkills: overrides.requiredSkills ?? ["TypeScript"],
    publishedAt:
      "publishedAt" in overrides
        ? overrides.publishedAt
        : "2026-12-09T12:00:00.000Z",
    applicationUrl:
      "applicationUrl" in overrides
        ? overrides.applicationUrl
        : `https://boards.greenhouse.io/acme/jobs/${id}`,
    visaSponsorship: overrides.visaSponsorship ?? null,
    timezones: overrides.timezones ?? null,
    seniority: overrides.seniority ?? "senior",
    language: overrides.language ?? "en",
    ...(overrides.fieldStates ? { fieldStates: overrides.fieldStates } : {}),
    ...(overrides.publishedWindow
      ? { publishedWindow: overrides.publishedWindow }
      : {}),
    ...(overrides.listingAvailability
      ? { listingAvailability: overrides.listingAvailability }
      : {}),
    sources: overrides.sources ?? [
      {
        provider,
        postingId: String(id),
        url: `https://boards.greenhouse.io/acme/jobs/${id}`,
        retrievedAt: "2026-12-10T12:00:00.000Z",
        evidence: [],
      },
    ],
  };
}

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

test("characterization: planned execution trims highest-priority-number units on capTotalPlannedUnits and summarizes scopes deterministically", async () => {
  const clock = createVirtualClock();
  const registry = new ProviderRegistry();
  const dispatchedUnits = [];

  registry.register({
    id: "planned-a",
    capabilities: { pagination: true, filters: [] },
    planExecution({ queries }) {
      const q = queries[0];
      return {
        strategy: "scoped-fair",
        groups: ["scope-beta", "scope-alpha"],
        units: [
          { id: "u-low", query: q, group: "scope-alpha", priority: 2 },
          { id: "u-high", query: q, group: "scope-beta", priority: 0 },
          { id: "u-mid", query: q, group: "scope-alpha", priority: 1 },
        ],
      };
    },
    async searchPage(_query, options) {
      dispatchedUnits.push(options.unit.id);
      return {
        opportunities: [
          makeOpportunity("planned-a", options.unit.id, {
            title: `Engineer ${options.unit.id}`,
          }),
        ],
        nextCursor: null,
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  const engine = new SearchEngine(registry, clock);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["planned-a"],
      policy: { requestBudget: 2 },
    },
  );

  // Ordered by priority ascending: u-high (0), u-mid (1); u-low (2) is skipped by budget.
  assert.deepEqual(dispatchedUnits, ["u-high", "u-mid"]);
  const exec = res.metadata.providers[0];
  assert.equal(exec.strategy, "scoped-fair");
  assert.equal(exec.plannedUnits, 3);
  assert.equal(exec.executedUnits, 2);
  assert.equal(exec.skippedUnits, 1);
  assert.deepEqual(exec.configuredScopes, ["scope-beta", "scope-alpha"]);
  assert.deepEqual(
    exec.scopes.map((s) => [s.scope, s.status, s.stopReason]),
    [
      ["scope-beta", "complete", "exhausted"],
      ["scope-alpha", "partial", "budget"],
    ],
  );
  assert.equal(exec.stopReason, "budget");
  assert.equal(exec.status, "partial");
});

test("characterization: publication verification skips confirmed dates, deduplicates canonical URLs, and handles verifier failure/throw", async () => {
  const clock = createVirtualClock();
  const registry = new ProviderRegistry();
  const verifiedUrls = [];

  registry.register({
    id: "verify-src",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [
          makeOpportunity("verify-src", "confirmed-1", {
            publishedAt: "2026-12-09T12:00:00.000Z",
            fieldStates: { publishedAt: "confirmed" },
          }),
          makeOpportunity("verify-src", "unknown-1", {
            title: "Engineer Alpha",
            publishedAt: null,
            applicationUrl:
              "https://boards.greenhouse.io/acme/jobs/701?utm_source=x",
            sources: [
              {
                provider: "verify-src",
                postingId: "u1",
                url: "https://boards.greenhouse.io/acme/jobs/701?utm_source=x",
                retrievedAt: "2026-12-10T12:00:00.000Z",
                evidence: [],
              },
            ],
          }),
          makeOpportunity("verify-src", "unknown-2", {
            title: "Engineer Beta",
            publishedAt: null,
            applicationUrl:
              "https://job-boards.greenhouse.io/acme/jobs/701?gh_src=abc",
            sources: [
              {
                provider: "verify-src",
                postingId: "u2",
                url: "https://job-boards.greenhouse.io/acme/jobs/701?gh_src=abc",
                retrievedAt: "2026-12-10T12:00:00.000Z",
                evidence: [],
              },
            ],
          }),
          makeOpportunity("verify-src", "throw-3", {
            title: "Engineer Gamma",
            publishedAt: null,
            applicationUrl: "https://boards.greenhouse.io/acme/jobs/702",
            sources: [
              {
                provider: "verify-src",
                postingId: "u3",
                url: "https://boards.greenhouse.io/acme/jobs/702",
                retrievedAt: "2026-12-10T12:00:00.000Z",
                evidence: [],
              },
            ],
          }),
        ],
        nextCursor: null,
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  const engine = new SearchEngine(registry, clock);
  const res = await engine.search(
    {
      query: "Engineer",
      filters: {
        publishedFrom: "2026-12-08T00:00:00.000Z",
        unknownPolicy: "include",
      },
    },
    {
      providers: ["verify-src"],
      verification: { enabled: true, maxRequests: 5 },
      publicationVerifier: {
        async verify(req) {
          verifiedUrls.push(req.url);
          if (req.url.includes("702")) {
            throw new Error("network boom");
          }
          return {
            status: "verified",
            requests: 1,
            publishedAt: "2026-12-09T00:00:00.000Z",
            sourcePrecedence: "json-ld",
            listingAvailability: "open",
            evidence: [
              {
                field: "publishedAt",
                excerpt: "datePosted: 2026-12-09",
                status: "confirmed",
              },
            ],
          };
        },
      },
    },
  );

  // Confirmed job skipped; unknown-1 and unknown-2 share canonical URL so only 1 outbound call for 701 + 1 for 702.
  assert.equal(verifiedUrls.length, 2);
  assert.equal(res.metadata.verification.enabled, true);
  assert.equal(res.metadata.verification.attempted, 2);
  assert.equal(res.metadata.verification.deduplicatedUrls, 1);
  assert.equal(res.metadata.verification.verified, 2);
  assert.equal(res.metadata.verification.failed, 1);
  assert.equal(res.metadata.verification.requests, 2);
  assert.equal(res.metadata.verification.stopReason, "exhausted");
  assert.ok(
    res.errors.some(
      (e) => e.stage === "publication-verification" && e.code === "unavailable",
    ),
  );
});

test("characterization: query expansion accounts reported usage even when response queries fail schema validation", async () => {
  const clock = createVirtualClock();
  const registry = new ProviderRegistry();
  registry.register({
    id: "basic",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [makeOpportunity("basic", "1")],
        nextCursor: null,
        usage: emptyUsage(),
        errors: [],
      };
    },
  });

  const expander = {
    id: "mock-llm",
    async expand() {
      return {
        queries: "not-an-array",
        usage: {
          inputTokens: 42,
          outputTokens: 17,
          reportedCost: { amount: 0.001, currency: "USD" },
          estimatedCost: null,
        },
      };
    },
  };

  const engine = new SearchEngine(registry, clock, [expander]);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["basic"],
      llm: { provider: "mock-llm", model: "test-model" },
    },
  );

  assert.equal(res.metadata.expansion.status, "fallback");
  assert.equal(res.metadata.expansion.usage.modelInvocations, 1);
  assert.equal(res.metadata.expansion.usage.inputTokens, 42);
  assert.equal(res.metadata.expansion.usage.outputTokens, 17);
  assert.equal(res.metadata.expansion.usage.reportedCost.amount, 0.001);
  assert.ok(
    res.errors.some(
      (e) => e.stage === "query-expansion" && e.code === "invalid-response",
    ),
  );
});

test("optional provider follow-ups respect shared caps, preliminary relevance and deadline", async () => {
  const registry = new ProviderRegistry();
  const clock = createVirtualClock();
  const calls = [];
  const policy = {
    maxRequests: 2,
    maxCandidates: 5,
    timeoutMs: 3000,
    accepts: () => true,
  };
  const seed = "https://example.org/careers";
  const page = {
    usage: emptyUsage(),
    errors: [],
    nextCursor: null,
    opportunities: [],
  };
  const candidate = (id) =>
    makeOpportunity("jobs", id, { publishedAt: null, applicationUrl: null });
  registry.register({
    id: "jobs",
    capabilities: { pagination: false, filters: [] },
    discovery: policy,
    enrichment: policy,
    planExecution: ({ queries }) => ({
      units: [{ id: "a", query: queries[0] }],
    }),
    async searchPage(_query, { followUp, timeoutMs, limit }) {
      calls.push({ followUp, timeoutMs, limit });
      if (!followUp)
        return {
          ...page,
          seeds: [seed, seed],
          opportunities: [
            candidate(1),
            candidate(2),
            { ...candidate(3), listingAvailability: "closed" },
          ],
        };
      if (followUp.kind === "discovery")
        return {
          ...page,
          seeds: ["https://example.org/jobs"],
          opportunities: [candidate(4)],
        };
      return {
        ...page,
        observations: followUp.urls.map((url) => ({
          url,
          fields: {
            publishedAt: "2026-12-09T04:00:00Z",
            applicationUrl: url + "/apply",
            company: "Unverified",
          },
        })),
      };
    },
  });
  const result = await new SearchEngine(registry, clock).search(
    { query: "Engineer", filters: { publishedFrom: "2026-12-08T00:00:00Z" } },
    {
      providers: ["jobs"],
      policy: {
        providerPageSize: 3,
        timeoutMs: 2000,
        deadlineMs: 1500,
        totalRequestBudget: 3,
      },
    },
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].followUp, { kind: "discovery", urls: [seed] });
  assert.equal(calls[2].timeoutMs, 1500);
  assert.equal(calls[2].followUp.urls.length, 3);
  assert.equal(result.metadata.usage.requests, 3);
  assert.equal(result.metadata.counts.valid, 4);
  assert.equal(result.opportunities.length, 3);
  for (const { job } of result.opportunities) {
    assert.equal(job.company, "Acme");
    assert.equal(job.fieldStates.applicationUrl, "inferred");
    assert.equal(job.publishedWindow.precision, "exact");
  }
});
