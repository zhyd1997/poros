import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { page, job, setup, run, manualClock } from "./engine-helpers.mjs";

test("candidate retrieval limits decouple maxResults from providerPageSize, cap memory, and preserve multi-provider fairness", async () => {
  const seenLimits = [];
  const makePaginated = (id, count) => (_, ctx) => {
    seenLimits.push([id, ctx.limit]);
    const start = ctx.cursor === null ? 0 : Number(ctx.cursor);
    const batch = [];
    for (let i = start; i < Math.min(count, start + ctx.limit); i++) {
      batch.push(job(id, `${id}-${i}`, { title: `Frontend Engineer ${i}` }));
    }
    const next =
      start + batch.length < count ? String(start + batch.length) : null;
    return page(batch, next);
  };

  // Requesting 5 final results should NOT restrict provider page size to 5.
  const engine1 = setup({ a: makePaginated("a", 30) });
  const r1 = await run(engine1, ["a"], { maxResults: 5, requestBudget: 2 });
  assert.equal(seenLimits[0][1], 25);
  assert.equal(r1.opportunities.length, 5);
  assert.equal(r1.metadata.counts.valid, 30);

  // maxCandidates caps in-memory accumulation and shares fairly across providers.
  const engine2 = setup({
    a: makePaginated("a", 50),
    b: makePaginated("b", 50),
  });
  const r2 = await run(engine2, ["a", "b"], {
    maxResults: 5,
    maxCandidates: 10,
    providerPageSize: 4,
    requestBudget: 5,
  });
  assert.equal(r2.metadata.counts.valid, 10);
  assert.equal(r2.opportunities.length, 5);
  // Each provider gets fair share (5 of 10) and stops cleanly with candidate-limit.
  assert.deepEqual(
    r2.metadata.providers.map((p) => [p.provider, p.valid, p.stopReason]),
    [
      ["a", 5, "candidate-limit"],
      ["b", 5, "candidate-limit"],
    ],
  );
});

test("planned execution enforces request budgets, executes original query across scopes before expanded variants, and reports skipped scopes", async () => {
  const scopes = ["s1", "s2", "s3", "s4", "s5"];
  const dispatched = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "scoped",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      const units = [];
      for (let qi = 0; qi < queries.length; qi++) {
        for (const scope of scopes) {
          units.push({
            id: `${scope}:${qi}`,
            group: scope,
            priority: qi,
            query: queries[qi],
            metadata: { scope, queryIndex: qi },
          });
        }
      }
      return { strategy: "per-scope", groups: scopes, units };
    },
    async searchPage(q, ctx) {
      dispatched.push([ctx.unit.id, q.text, ctx.limit]);
      return page([
        job("scoped", `${ctx.unit.id}-job`, {
          title: `${q.text} (${ctx.unit.group})`,
        }),
      ]);
    },
  });

  // 1. Five scopes with budget=3: dispatches only 3, never increases budget, reports 2 skipped.
  const engine = new SearchEngine(registry);
  const insufficient = await engine.search(
    { query: "Engineer" },
    { providers: ["scoped"], policy: { requestBudget: 3 } },
  );
  assert.equal(insufficient.metadata.status, "partial");
  assert.equal(insufficient.metadata.usage.requests, 3);
  const p3 = insufficient.metadata.providers[0];
  assert.equal(p3.strategy, "per-scope");
  assert.equal(p3.plannedUnits, 5);
  assert.equal(p3.executedUnits, 3);
  assert.equal(p3.skippedUnits, 2);
  assert.equal(p3.stopReason, "budget");
  assert.deepEqual(
    p3.scopes.map((s) => [s.scope, s.status, s.attempts, s.stopReason]),
    [
      ["s1", "complete", 1, "exhausted"],
      ["s2", "complete", 1, "exhausted"],
      ["s3", "complete", 1, "exhausted"],
      ["s4", "skipped", 0, "budget"],
      ["s5", "skipped", 0, "budget"],
    ],
  );
  assert.deepEqual(
    dispatched.map(([id]) => id),
    ["s1:0", "s2:0", "s3:0"],
  );

  // 2. Five scopes + LLM expansion (2 variants = 15 planned units) with budget=7:
  // Round 1 covers all 5 scopes with original query BEFORE any expanded query runs.
  dispatched.length = 0;
  let expanderCalls = 0;
  const expandedEngine = new SearchEngine(registry, undefined, [
    {
      id: "mock",
      async expand() {
        expanderCalls++;
        return { queries: ["Staff Engineer", "Principal Engineer"] };
      },
    },
  ]);
  const withExpansion = await expandedEngine.search(
    { query: "Engineer" },
    {
      providers: ["scoped"],
      llm: { provider: "mock", model: "demo" },
      policy: { requestBudget: 7 },
    },
  );
  assert.equal(expanderCalls, 1);
  assert.equal(withExpansion.metadata.usage.requests, 7);
  assert.deepEqual(
    dispatched.map(([id, text]) => [id, text]),
    [
      ["s1:0", "Engineer"],
      ["s2:0", "Engineer"],
      ["s3:0", "Engineer"],
      ["s4:0", "Engineer"],
      ["s5:0", "Engineer"],
      ["s1:1", "Staff Engineer"],
      ["s2:1", "Staff Engineer"],
    ],
  );
  const p7 = withExpansion.metadata.providers[0];
  assert.equal(p7.plannedUnits, 15);
  assert.equal(p7.executedUnits, 7);
  assert.equal(p7.skippedUnits, 8);
  assert.deepEqual(
    p7.scopes.map((s) => [
      s.scope,
      s.status,
      s.plannedUnits,
      s.executedUnits,
      s.stopReason,
    ]),
    [
      ["s1", "partial", 3, 2, "budget"],
      ["s2", "partial", 3, 2, "budget"],
      ["s3", "partial", 3, 1, "budget"],
      ["s4", "partial", 3, 1, "budget"],
      ["s5", "partial", 3, 1, "budget"],
    ],
  );
});

test("planned execution schedules retries and continuations fairly so one scope cannot starve other scopes", async () => {
  const time = manualClock();
  const order = [];
  const attemptsByUnit = new Map();
  const registry = new ProviderRegistry();
  registry.register({
    id: "fair",
    capabilities: { pagination: true, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["a", "b", "c"],
        units: ["a", "b", "c"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      const id = ctx.unit.id;
      const n = (attemptsByUnit.get(id) ?? 0) + 1;
      attemptsByUnit.set(id, n);
      order.push([id, n, ctx.cursor]);
      // Scope "a" fails transiently on attempt 1 -> must NOT retry ahead of "b" and "c".
      if (id === "a:0" && n === 1) {
        return page([], null, [
          {
            provider: "fair",
            code: "unavailable",
            message: "503",
            retryable: true,
          },
        ]);
      }
      // Scope "b" returns a continuation cursor -> must NOT paginate ahead of "c".
      if (id === "b:0" && ctx.cursor === null) {
        return page([job("fair", "b-1")], "b-p2");
      }
      return page([job("fair", `${id}-${n}`)]);
    },
  });

  const engine = new SearchEngine(registry, time);
  const promise = engine.search(
    { query: "Engineer" },
    { providers: ["fair"], policy: { requestBudget: 5, retries: 1 } },
  );
  await time.advance(500);
  const res = await promise;
  assert.equal(res.metadata.status, "complete");
  // Initial attempts for a, b, c ALL precede a's retry and b's continuation!
  assert.deepEqual(
    order.slice(0, 3).map(([id]) => id),
    ["a:0", "b:0", "c:0"],
  );
  assert.equal(order.length, 5);
  assert.equal(res.metadata.usage.requests, 5);
  assert.equal(res.metadata.usage.retries, 1);
});
