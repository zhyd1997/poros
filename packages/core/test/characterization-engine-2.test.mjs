import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  emptyUsage,
  createVirtualClock,
  makeOpportunity,
} from "./characterization-engine-helpers.mjs";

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
