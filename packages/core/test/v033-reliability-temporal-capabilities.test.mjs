import assert from "node:assert/strict";
import test from "node:test";
import {
  HOSTED_EXECUTION_BOUNDS,
  ProviderRegistry,
  SearchEngine,
  enforceExecutionPolicyBounds,
  executionPolicySchema,
} from "../dist/index.js";
import {
  manualClock,
  makeJob,
} from "./v033-reliability-temporal-capabilities-helpers.mjs";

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
