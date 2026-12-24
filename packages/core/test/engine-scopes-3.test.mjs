import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { usage, page, job, manualClock } from "./engine-helpers.mjs";

test("scope-level failures isolate unrelated scopes while provider-wide failures (401/402/exhausted 429) stop remaining scopes", async () => {
  // 1. Scope-level failure (unavailable on s2) preserves s1 and s3 results.
  const r1 = new ProviderRegistry();
  r1.register({
    id: "iso",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      if (ctx.unit.group === "s2") {
        return page([], null, [
          {
            provider: "iso",
            code: "unavailable",
            message: "503",
            retryable: false,
          },
        ]);
      }
      return page([job("iso", `${ctx.unit.group}-1`)]);
    },
  });
  const isoRes = await new SearchEngine(r1).search(
    { query: "Engineer" },
    { providers: ["iso"], policy: { requestBudget: 3, retries: 0 } },
  );
  assert.equal(isoRes.metadata.status, "partial");
  assert.equal(isoRes.opportunities.length, 2);
  assert.deepEqual(
    isoRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["s1", "complete", "exhausted"],
      ["s2", "failed", "error"],
      ["s3", "complete", "exhausted"],
    ],
  );
  assert.equal(isoRes.errors[0].scope, "s2");

  // 2. Provider-wide non-retryable quota exhaustion (HTTP 402 -> non-retryable rate-limited) on s2 stops s3 & s4 while preserving s1.
  let quotaCalls = 0;
  const r2 = new ProviderRegistry();
  r2.register({
    id: "quota",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3", "s4"],
        units: ["s1", "s2", "s3", "s4"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      quotaCalls++;
      if (ctx.unit.group === "s2") {
        return page([], null, [
          {
            provider: "quota",
            code: "rate-limited",
            message: "402",
            retryable: false,
          },
        ]);
      }
      return page([job("quota", `${ctx.unit.group}-1`)]);
    },
  });
  const quotaRes = await new SearchEngine(r2).search(
    { query: "Engineer" },
    { providers: ["quota"], policy: { requestBudget: 4, retries: 1 } },
  );
  assert.equal(quotaCalls, 2);
  assert.equal(quotaRes.metadata.status, "partial");
  assert.equal(quotaRes.opportunities.length, 1);
  assert.deepEqual(
    quotaRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.attempts,
      s.stopReason,
    ]),
    [
      ["s1", "complete", 1, "exhausted"],
      ["s2", "failed", 1, "error"],
      ["s3", "skipped", 0, "error"],
      ["s4", "skipped", 0, "error"],
    ],
  );

  // 3. Unauthorized stops immediately on s1 without dispatching s2 or s3.
  let authCalls = 0;
  const r3 = new ProviderRegistry();
  r3.register({
    id: "unauth",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage() {
      authCalls++;
      return {
        opportunities: [],
        nextCursor: null,
        errors: [
          {
            provider: "unauth",
            code: "unauthorized",
            message: "401",
            retryable: false,
          },
        ],
        usage: { ...usage, requests: 0 },
      };
    },
  });
  const authRes = await new SearchEngine(r3).search(
    { query: "Engineer" },
    { providers: ["unauth"], policy: { requestBudget: 3 } },
  );
  assert.equal(authCalls, 1);
  assert.equal(authRes.metadata.status, "failed");
  assert.equal(authRes.metadata.usage.requests, 0);
  assert.deepEqual(
    authRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["s1", "failed", "unauthorized"],
      ["s2", "skipped", "unauthorized"],
      ["s3", "skipped", "unauthorized"],
    ],
  );
});

test("cancellation and deadlines stop queued execution units while preserving earlier results and accounting timed-out requests", async () => {
  // 1. Caller cancellation after s1 completes stops s2 and s3.
  const controller = new AbortController();
  const dispatched = [];
  const r1 = new ProviderRegistry();
  r1.register({
    id: "cancel",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      dispatched.push(ctx.unit.group);
      if (ctx.unit.group === "s1") {
        return page([job("cancel", "s1-1")]);
      }
      if (ctx.unit.group === "s2") {
        controller.abort();
        return new Promise(() => {});
      }
      return page([job("cancel", `${ctx.unit.group}-1`)]);
    },
  });
  const cancelRes = await new SearchEngine(r1).search(
    { query: "Engineer" },
    {
      providers: ["cancel"],
      signal: controller.signal,
      policy: { requestBudget: 3 },
    },
  );
  assert.deepEqual(dispatched, ["s1", "s2"]);
  assert.equal(cancelRes.opportunities.length, 1);
  assert.equal(cancelRes.metadata.usage.requests, 2);
  assert.equal(cancelRes.metadata.providers[0].stopReason, "cancelled");
  assert.deepEqual(
    cancelRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["s1", "complete", "exhausted"],
      ["s2", "failed", "cancelled"],
      ["s3", "skipped", "cancelled"],
    ],
  );

  // 2. Per-request timeout on s2 is accounted for in usage.requests while deadline prevents s3.
  const time = manualClock();
  const deadlineDispatched = [];
  const r2 = new ProviderRegistry();
  r2.register({
    id: "slow",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["s1", "s2", "s3"],
        units: ["s1", "s2", "s3"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      deadlineDispatched.push(ctx.unit.group);
      if (ctx.unit.group === "s1") return page([job("slow", "s1-1")]);
      // Hang until aborted by timeout/deadline.
      return new Promise(() => {});
    },
  });
  const slowEngine = new SearchEngine(r2, time);
  const slowPromise = slowEngine.search(
    { query: "Engineer" },
    {
      providers: ["slow"],
      policy: { requestBudget: 3, timeoutMs: 100, deadlineMs: 100, retries: 0 },
    },
  );
  await time.advance(150);
  const slowRes = await slowPromise;
  assert.deepEqual(deadlineDispatched, ["s1", "s2"]);
  assert.equal(slowRes.opportunities.length, 1);
  assert.equal(slowRes.metadata.usage.requests, 2);
  assert.equal(slowRes.metadata.providers[0].stopReason, "deadline");
  assert.equal(slowRes.metadata.providers[0].scopes[2].status, "skipped");
  assert.equal(slowRes.metadata.providers[0].scopes[2].stopReason, "deadline");
});
