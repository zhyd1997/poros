import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { page, job, manualClock } from "./engine-helpers.mjs";

test("duplicate opportunities discovered across multiple scopes merge cleanly without inflating reliability and rank identically regardless of scope order", async () => {
  const runWithOrder = async (scopeOrder) => {
    const registry = new ProviderRegistry();
    registry.register({
      id: "exa",
      capabilities: { pagination: false, filters: [] },
      planExecution({ queries }) {
        return {
          strategy: "per-scope",
          groups: scopeOrder,
          units: scopeOrder.map((scope) => ({
            id: `${scope}:0`,
            group: scope,
            priority: 0,
            query: queries[0],
          })),
        };
      },
      async searchPage(_, ctx) {
        const sharedAts = job("exa", "gh-100", {
          title: "Senior Frontend Engineer",
          applicationUrl: "https://boards.greenhouse.io/acme/jobs/100",
          sources: [
            {
              provider: "exa",
              postingId: "gh-100",
              url: "https://boards.greenhouse.io/acme/jobs/100",
              retrievedAt: "2026-06-02T00:00:00Z",
              evidence: [
                {
                  field: "discovery_scope",
                  excerpt: ctx.unit.group,
                  status: "confirmed",
                },
              ],
            },
          ],
        });
        const uniqueItem = job("exa", `${ctx.unit.group}-only`, {
          title: `Frontend Engineer (${ctx.unit.group})`,
          sources: [
            {
              provider: "exa",
              postingId: `${ctx.unit.group}-only`,
              url: `https://example.org/jobs/${ctx.unit.group}-only`,
              retrievedAt: "2026-06-02T00:00:00Z",
              evidence: [
                {
                  field: "discovery_scope",
                  excerpt: ctx.unit.group,
                  status: "confirmed",
                },
              ],
            },
          ],
        });
        return page([sharedAts, uniqueItem]);
      },
    });
    return new SearchEngine(registry).search(
      { query: "Senior Frontend Engineer" },
      { providers: ["exa"], policy: { requestBudget: 3 } },
    );
  };

  const singleScope = await runWithOrder(["ats"]);
  const forward = await runWithOrder(["ats", "career-sites", "community"]);
  const reversed = await runWithOrder(["community", "career-sites", "ats"]);

  // Shared ATS posting is merged into 1 unique opportunity (1 shared + 3 unique = 4 total).
  assert.equal(forward.opportunities.length, 4);
  assert.equal(reversed.opportunities.length, 4);
  // Repeated discovery across 3 scopes must NOT inflate score vs discovering it in 1 scope!
  const sharedSingle = singleScope.opportunities.find(
    (o) =>
      o.job.applicationUrl === "https://boards.greenhouse.io/acme/jobs/100",
  );
  const sharedMulti = forward.opportunities.find(
    (o) =>
      o.job.applicationUrl === "https://boards.greenhouse.io/acme/jobs/100",
  );
  assert.equal(sharedMulti.score, sharedSingle.score);
  assert.deepEqual(sharedMulti.contributions, sharedSingle.contributions);
  // Final ranking & scores are completely invariant to scope execution order!
  assert.deepEqual(
    forward.opportunities.map((o) => [o.job.title, o.score]),
    reversed.opportunities.map((o) => [o.job.title, o.score]),
  );
});

test("planning rejects uncontrolled execution-unit amplification exceeding EXECUTION_LIMITS", async () => {
  const registry = new ProviderRegistry();
  registry.register({
    id: "amplified",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        units: Array.from({ length: 51 }, (_, i) => ({
          id: `u:${i}`,
          group: `g${i}`,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage() {
      return page();
    },
  });
  const engine = new SearchEngine(registry);
  assert.throws(
    () => engine.plan({ query: "Engineer" }, { providers: ["amplified"] }),
    /Invalid provider execution plan|exceeds maximum unit limit/,
  );
});

test("planned execution honors Retry-After on HTTP 429 and stops remaining scopes when rate-limit retries are exhausted", async () => {
  const time = manualClock();
  const timestamps = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "rl",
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
      timestamps.push([ctx.unit.group, time.monotonic()]);
      return page([], null, [
        {
          provider: "rl",
          code: "rate-limited",
          message: "429",
          retryable: true,
          retryAfterMs: 400,
        },
      ]);
    },
  });

  const engine = new SearchEngine(registry, time);
  const promise = engine.search(
    { query: "Engineer" },
    { providers: ["rl"], policy: { requestBudget: 5, retries: 1 } },
  );
  await time.advance(1000);
  const res = await promise;
  // s1 fails with 429 (Retry-After 400ms) -> provider backoff holds all dispatches until >= 400ms.
  // After 400ms, next attempt also fails 429 -> once retries exhausted, remaining scopes are skipped!
  assert.ok(timestamps.length >= 2);
  assert.ok(timestamps[1][1] - timestamps[0][1] >= 400);
  assert.equal(res.metadata.status, "failed");
  assert.equal(res.metadata.providers[0].stopReason, "error");
  assert.ok(
    res.metadata.providers[0].scopes.some(
      (s) => s.status === "skipped" && s.stopReason === "error",
    ),
  );
});
