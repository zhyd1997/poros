import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  usage,
  page,
  job,
  setup,
  run,
  manualClock,
} from "./engine-helpers.mjs";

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

test("per-scope candidate pool allocation prevents dominant scope starvation, redistributes unused capacity, and respects global limits", async () => {
  const limitsSeen = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "pool",
    capabilities: { pagination: false, filters: [] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["dominant", "sparse", "third", "fourth"],
        units: ["dominant", "sparse", "third", "fourth"].map((scope) => ({
          id: `${scope}:0`,
          group: scope,
          priority: 0,
          query: queries[0],
        })),
      };
    },
    async searchPage(_, ctx) {
      limitsSeen.push([ctx.unit.group, ctx.limit]);
      if (ctx.unit.group === "dominant") {
        // Upstream ignores limit and returns 20 items; Core must cap at scopeCap!
        return page(
          Array.from({ length: 20 }, (_, i) => job("pool", `dom-${i}`)),
        );
      }
      if (ctx.unit.group === "sparse") {
        // Returns only 1 item -> unused capacity redistributed to third and fourth!
        return page([job("pool", "sparse-0")]);
      }
      return page(
        Array.from({ length: ctx.limit }, (_, i) =>
          job("pool", `${ctx.unit.group}-${i}`),
        ),
      );
    },
  });

  const engine = new SearchEngine(registry);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["pool"],
      policy: {
        requestBudget: 4,
        maxCandidates: 12,
        maxCandidatesPerProvider: 12,
        providerPageSize: 25,
        maxResults: 25,
      },
    },
  );
  // dominant gets ceil(12/4)=3 (capped even though upstream returned 20).
  // sparse gets ceil(9/3)=3, returns 1 -> remaining=8.
  // third gets ceil(8/2)=4, returns 4 -> remaining=4.
  // fourth gets ceil(4/1)=4, returns 4 -> total=12.
  assert.deepEqual(limitsSeen, [
    ["dominant", 3],
    ["sparse", 3],
    ["third", 4],
    ["fourth", 4],
  ]);
  const p = res.metadata.providers[0];
  assert.equal(p.valid, 12);
  assert.deepEqual(
    p.scopes.map((s) => [s.scope, s.valid, s.stopReason]),
    [
      ["dominant", 3, "candidate-limit"],
      ["sparse", 1, "exhausted"],
      ["third", 4, "exhausted"],
      ["fourth", 4, "exhausted"],
    ],
  );
});

test("multi-provider shared totalRequestBudget bounds planned execution across providers fairly", async () => {
  const calls = [];
  const makeScoped = (id) => ({
    id,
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
      calls.push(`${id}:${ctx.unit.group}`);
      return page([job(id, `${ctx.unit.group}-1`)]);
    },
  });
  const registry = new ProviderRegistry();
  registry.register(makeScoped("alpha"));
  registry.register(makeScoped("beta"));
  const engine = new SearchEngine(registry);
  const res = await engine.search(
    { query: "Engineer" },
    {
      providers: ["alpha", "beta"],
      policy: { concurrency: 2, requestBudget: 4, totalRequestBudget: 5 },
    },
  );
  assert.equal(calls.length, 5);
  assert.equal(res.metadata.usage.requests, 5);
  assert.equal(res.metadata.status, "partial");
  assert.ok(res.metadata.providers.every((p) => p.attempts >= 2));
  assert.ok(
    res.metadata.providers.some((p) =>
      p.scopes.some((s) => s.status === "skipped" && s.stopReason === "budget"),
    ),
  );
});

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
