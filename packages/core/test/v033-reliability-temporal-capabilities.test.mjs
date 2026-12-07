import assert from "node:assert/strict";
import test from "node:test";
import {
  HOSTED_EXECUTION_BOUNDS,
  ProviderRegistry,
  SearchEngine,
  classifyTemporalStatus,
  describeProviderFilterCapabilities,
  enforceExecutionPolicyBounds,
  executionPolicySchema,
  planFilterPushdown,
  reconcilePublicationTemporal,
} from "../dist/index.js";

function manualClock(startMs = Date.parse("2026-12-07T12:00:00.000Z")) {
  let now = startMs;
  let monotonic = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    monotonic: () => monotonic,
    random: () => 0,
    schedule(cb, ms) {
      const id = nextId++;
      timers.set(id, { at: monotonic + Math.max(0, ms), cb });
      return () => timers.delete(id);
    },
    advance(ms) {
      const target = monotonic + ms;
      while (true) {
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, entry] of timers) {
          if (entry.at <= target && entry.at < earliestAt) {
            earliestAt = entry.at;
            earliestId = id;
          }
        }
        if (earliestId === null) break;
        const entry = timers.get(earliestId);
        timers.delete(earliestId);
        now += earliestAt - monotonic;
        monotonic = earliestAt;
        entry.cb();
      }
      now += target - monotonic;
      monotonic = target;
    },
  };
}

function makeJob(overrides = {}) {
  return {
    title: "Senior TypeScript Engineer",
    language: "en",
    company: "Acme Labs",
    excerpt: "Remote TypeScript engineering role.",
    locations: ["Remote"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-07T06:00:00.000Z",
    updatedAt: null,
    applicationUrl: "https://jobs.example.com/roles/1",
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: "senior",
    sources: [
      {
        provider: "jobo",
        url: "https://jobs.example.com/roles/1",
        postingId: "role-1",
        retrievedAt: "2026-12-07T12:00:00.000Z",
        evidence: [],
      },
    ],
    ...overrides,
  };
}

test("v0.3.3 Workstream B: per-provider timeout overrides, deadline clamping, wasteful retry skip, and partial timeout isolation", async () => {
  const bounded = enforceExecutionPolicyBounds(
    executionPolicySchema.parse({
      timeoutMs: 8000,
      deadlineMs: 25000,
      providerTimeouts: { serpapi: 22000, jobo: 15000 },
    }),
    HOSTED_EXECUTION_BOUNDS,
  );
  // serpapi capped at 20000 by HOSTED_EXECUTION_BOUNDS.providerMaxTimeouts, jobo capped at global maxTimeoutMs 10000
  assert.equal(bounded.providerTimeouts?.serpapi, 20000);
  assert.equal(bounded.providerTimeouts?.jobo, 10000);

  const observedTimeouts = {};
  let retryAttempts = 0;

  const emptyUsage = {
    requests: 1,
    retries: 0,
    modelInvocations: 0,
    inputTokens: null,
    outputTokens: null,
    reportedCost: null,
    estimatedCost: null,
  };

  const registry = new ProviderRegistry();
  registry.register({
    id: "serpapi",
    capabilities: { pagination: true, filters: [] },
    async searchPage(_query, ctx) {
      observedTimeouts.serpapi = ctx.timeoutMs;
      // Wait for abort signal to simulate a slow upstream timing out
      await new Promise((_resolve, reject) => {
        ctx.signal.addEventListener(
          "abort",
          () => reject(new Error("aborted")),
          {
            once: true,
          },
        );
      });
      return {
        opportunities: [],
        nextCursor: null,
        errors: [],
        usage: emptyUsage,
      };
    },
  });
  registry.register({
    id: "jobo",
    capabilities: { pagination: true, filters: ["publishedFrom"] },
    async searchPage(_query, ctx) {
      observedTimeouts.jobo = ctx.timeoutMs;
      return {
        opportunities: [makeJob()],
        nextCursor: null,
        errors: [],
        usage: emptyUsage,
      };
    },
  });
  registry.register({
    id: "flaky",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      retryAttempts++;
      return {
        opportunities: [],
        nextCursor: null,
        errors: [
          {
            provider: "flaky",
            code: "unavailable",
            message: "Transient 503",
            retryable: true,
            retryAfterMs: 400,
          },
        ],
        usage: emptyUsage,
      };
    },
  });

  // 1) Provider-specific timeouts + partial execution preserving jobo when serpapi times out
  const clock1 = manualClock();
  const engine1 = new SearchEngine(registry, clock1);
  const searchPromise = engine1.search(
    { query: "TypeScript Engineer" },
    {
      providers: ["serpapi", "jobo"],
      policy: {
        timeoutMs: 200,
        providerTimeouts: { serpapi: 600 },
        deadlineMs: 1500,
        retries: 0,
        concurrency: 2,
      },
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  clock1.advance(700);
  const res1 = await searchPromise;

  assert.equal(observedTimeouts.jobo, 200);
  assert.equal(observedTimeouts.serpapi, 600);
  assert.equal(res1.metadata.status, "partial");
  assert.equal(res1.opportunities.length, 1);
  const serpExec = res1.metadata.providers.find(
    (p) => p.provider === "serpapi",
  );
  const joboExec = res1.metadata.providers.find((p) => p.provider === "jobo");
  assert.equal(serpExec?.status, "failed");
  assert.equal(serpExec?.stopReason, "timeout");
  assert.equal(serpExec?.timeoutMs, 600);
  assert.equal(serpExec?.timedOutAttempts, 1);
  assert.equal(joboExec?.status, "complete");

  // 2) Deadline-aware retry skip: retryAfterMs (400) + min execution window > deadlineMs (450) -> 0 retries dispatched
  const clock2 = manualClock();
  const engine2 = new SearchEngine(registry, clock2);
  retryAttempts = 0;
  const res2 = await engine2.search(
    { query: "TypeScript Engineer" },
    {
      providers: ["flaky"],
      policy: {
        timeoutMs: 400,
        deadlineMs: 450,
        retries: 2,
      },
    },
  );
  assert.equal(retryAttempts, 1);
  assert.equal(res2.metadata.usage.retries, 0);
  assert.equal(res2.metadata.providers[0]?.stopReason, "deadline");
});

test("v0.3.3 Workstream C: relative publication evidence reconciliation, all 7 temporalStatus states, and bounded URL-deduplicated verification", async () => {
  const refIso = "2026-12-07T12:00:00.000Z";
  const refMs = Date.parse(refIso);

  // Relative phrases ("Just posted", "14 hours ago", "2 days ago", "30+ days ago", Chinese)
  const cases = [
    ["Just posted", "relative"],
    ["14 hours ago", "relative"],
    ["Posted 2 days ago", "relative"],
    ["30+ days ago", "approximate"],
    ["发布于 3小时前", "relative"],
  ];
  for (const [phrase, expectedPrecision] of cases) {
    const rec = reconcilePublicationTemporal(
      [
        makeJob({
          publishedAt: null,
          sources: [
            {
              provider: "serpapi",
              url: "https://jobs.example.com/rel",
              postingId: null,
              retrievedAt: refIso,
              evidence: [
                {
                  field: "relative_posted_at",
                  excerpt: phrase,
                  status: "inferred",
                },
              ],
            },
          ],
        }),
      ],
      refMs,
    );
    assert.equal(rec.publishedAt, null);
    assert.equal(rec.state, "inferred");
    assert.equal(rec.publishedWindow?.precision, expectedPrecision);
    assert.ok(rec.publishedWindow?.earliest || rec.publishedWindow?.latest);
  }

  // All 7 temporalStatus classifications
  const fromMs = Date.parse("2026-12-05T12:00:00.000Z");
  const untilMs = Date.parse("2026-12-07T12:00:00.000Z");
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-06T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
      },
      "confirmed",
      fromMs,
      untilMs,
    ),
    "verified-in-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-06T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
      },
      "inferred",
      fromMs,
      untilMs,
    ),
    "inferred-in-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "approximate",
        earliest: "2026-12-04T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
        originalText: "2 days ago",
      },
      "inferred",
      fromMs,
      untilMs,
    ),
    "possibly-in-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-01T12:00:00.000Z",
        latest: "2026-12-01T12:00:00.000Z",
      },
      "confirmed",
      fromMs,
      untilMs,
    ),
    "verified-outside-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-01T12:00:00.000Z",
        latest: "2026-12-01T12:00:00.000Z",
      },
      "inferred",
      fromMs,
      untilMs,
    ),
    "inferred-outside-window",
  );
  assert.equal(
    classifyTemporalStatus(
      { precision: "unknown", earliest: null, latest: null },
      "unknown",
      fromMs,
      untilMs,
    ),
    "unknown",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-06T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
      },
      "conflicting",
      fromMs,
      untilMs,
    ),
    "conflicting",
  );

  // Bounded, URL-deduplicated opt-in publication verification + resultLimit metadata
  const verifiedUrls = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "exa",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [
          makeJob({
            title: "Engineer A",
            publishedAt: null,
            applicationUrl: "https://boards.example.com/a",
            sources: [
              {
                provider: "exa",
                url: "https://boards.example.com/a",
                postingId: "a",
                retrievedAt: refIso,
                evidence: [],
              },
            ],
          }),
          makeJob({
            title: "Engineer B (same URL)",
            publishedAt: null,
            applicationUrl: "https://boards.example.com/a",
            sources: [
              {
                provider: "exa",
                url: "https://boards.example.com/a",
                postingId: "b",
                retrievedAt: refIso,
                evidence: [],
              },
            ],
          }),
          makeJob({
            title: "Engineer C (outside window after verify)",
            publishedAt: null,
            applicationUrl: "https://boards.example.com/c",
            sources: [
              {
                provider: "exa",
                url: "https://boards.example.com/c",
                postingId: "c",
                retrievedAt: refIso,
                evidence: [],
              },
            ],
          }),
        ],
        nextCursor: null,
        errors: [],
        usage: {
          requests: 1,
          retries: 0,
          modelInvocations: 0,
          inputTokens: null,
          outputTokens: null,
          reportedCost: null,
          estimatedCost: null,
        },
      };
    },
  });

  const engine = new SearchEngine(registry, manualClock(refMs));
  const result = await engine.search(
    {
      query: "Engineer",
      filters: {
        publishedFrom: "2026-12-05T12:00:00.000Z",
        unknownPolicy: "include",
      },
    },
    {
      providers: ["exa"],
      policy: { maxResults: 1 },
      verification: { enabled: true, maxRequests: 3, timeoutMs: 2000 },
      publicationVerifier: {
        async verify(req) {
          verifiedUrls.push(req.url);
          if (req.url.endsWith("/a")) {
            return {
              status: "verified",
              requests: 1,
              publishedAt: "2026-12-07T08:00:00.000Z",
              publishedState: "confirmed",
              listingAvailability: "unknown",
              sourcePrecedence: "json-ld",
              evidence: [
                {
                  field: "published_at",
                  excerpt: "json_ld.datePosted=2026-12-07T08:00:00.000Z",
                  status: "confirmed",
                },
              ],
            };
          }
          return {
            status: "verified",
            requests: 1,
            publishedAt: "2026-11-01T08:00:00.000Z",
            publishedState: "confirmed",
            listingAvailability: "expired",
            sourcePrecedence: "json-ld",
          };
        },
      },
    },
  );

  // Deduplicated URL (/a appears on Engineer A + B -> only 1 fetch for /a, 1 for /c)
  assert.deepEqual(verifiedUrls.sort(), [
    "https://boards.example.com/a",
    "https://boards.example.com/c",
  ]);
  assert.equal(result.metadata.verification?.enabled, true);
  assert.equal(result.metadata.verification?.requests, 2);
  assert.equal(result.metadata.verification?.deduplicatedUrls, 1);
  assert.equal(result.metadata.verification?.verified, 3);
  // Engineer C was verified outside window and filtered out; A & B matched -> maxResults=1 produces resultLimit
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.opportunities[0]?.temporalStatus, "verified-in-window");
  assert.equal(result.metadata.resultLimit?.limited, true);
  assert.equal(result.metadata.resultLimit?.reason, "max-results");
  assert.equal(result.metadata.resultLimit?.maxResults, 1);
});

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
