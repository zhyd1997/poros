import assert from "node:assert/strict";
import test from "node:test";
import {
  page,
  job,
  setup,
  deferred,
  tick,
  manualClock,
  selection,
} from "./engine-helpers.mjs";

test("expansion is opt-in; planning validates selection and makes zero model calls", async () => {
  let calls = 0;
  const adapter = {
    id: "fixture",
    async expand() {
      calls++;
      return { queries: [] };
    },
  };
  const engine = setup({ a: () => page() }, undefined, [adapter]);
  const request = { query: "Frontend" },
    options = { providers: ["a"] };
  assert.deepEqual(
    engine.plan(request, { ...options, llm: selection }).llm,
    selection,
  );
  assert.throws(
    () => setup({}, undefined, [adapter, adapter]),
    /Duplicate query expander/,
  );
  await assert.rejects(
    engine.search(request, {
      ...options,
      llm: { ...selection, provider: "unknown" },
    }),
    /Unknown query expander/,
  );
  await assert.rejects(
    engine.search(request, { ...options, llm: { ...selection, model: " " } }),
  );
  const baseline = await engine.search(request, options);
  assert.equal(calls, 0);
  assert.equal(baseline.metadata.usage.modelInvocations, 0);
  assert.equal(baseline.metadata.expansion, undefined);
});

test("one expansion serves several providers; filters, cursor state and attempt budgets survive query changes", async () => {
  const dispatched = { a: [], b: [] };
  const makeProvider =
    (id) =>
    (q, { cursor }) => {
      dispatched[id].push([q.text, cursor, q.filters]);
      return page(!cursor ? [job(id, q.text)] : [], cursor ? null : "next");
    };
  let calls = 0;
  const engine = setup(
    { a: makeProvider("a"), b: makeProvider("b") },
    undefined,
    [
      {
        id: "fixture",
        async expand(query, context) {
          calls++;
          assert.equal(query, "Frontend");
          assert.equal(context.model, selection.model);
          assert.deepEqual(Object.keys(context).sort(), ["model", "signal"]);
          return {
            queries: ["UI engineer", "Web engineer"],
            usage: { inputTokens: 11, outputTokens: 4 },
          };
        },
      },
    ],
  );
  const result = await engine.search(
    { query: "Frontend", filters: { remote: true, locations: ["London"] } },
    {
      providers: ["a", "b"],
      llm: selection,
      policy: { requestBudget: 6, providerBudgets: { b: 3 } },
    },
  );
  assert.equal(calls, 1);
  assert.deepEqual(
    dispatched.a.map(([q, c]) => [q, c]),
    ["Frontend", "UI engineer", "Web engineer"].flatMap((q) => [
      [q, null],
      [q, "next"],
    ]),
  );
  assert.deepEqual(dispatched.b, dispatched.a.slice(0, 3));
  assert.ok(dispatched.a.every(([, , f]) => f.remote === true && !f.locations));
  assert.deepEqual(
    result.metadata.providers.map((p) => p.stopReason),
    ["exhausted", "budget"],
  );
  assert.equal(result.metadata.usage.requests, 9);
  assert.equal(result.metadata.usage.modelInvocations, 1);
  assert.equal(result.metadata.usage.inputTokens, 11);
  assert.equal(result.metadata.usage.outputTokens, 4);
  assert.equal(result.metadata.expansion.status, "expanded");
  assert.equal(result.metadata.expansion.additionalQueries, 2);
});

test("normalized duplicate queries do not spend provider budget", async () => {
  const seen = [];
  const engine = setup(
    {
      a: (q) => {
        seen.push(q.text);
        return page();
      },
    },
    undefined,
    [
      {
        id: "fixture",
        async expand() {
          return { queries: [" UI   Engineer ", "ui engineer"] };
        },
      },
    ],
  );
  const result = await engine.search(
    { query: "ui engineer" },
    { providers: ["a"], llm: selection },
  );
  assert.deepEqual(seen, ["ui engineer"]);
  assert.equal(result.metadata.expansion.status, "unchanged");
});
for (const [label, expand, code] of [
  [
    "malformed",
    async () => ({ queries: ["ok", 42], usage: { inputTokens: 3 } }),
    "invalid-response",
  ],
  [
    "oversized",
    async () => ({ queries: ["one", "two", "three"] }),
    "invalid-response",
  ],
  [
    "exception",
    async () => {
      throw Error("sensitive model diagnostic");
    },
    "unavailable",
  ],
]) {
  test(
    label + " model output falls back once with sanitized diagnostics",
    async () => {
      const seen = [];
      const engine = setup(
        {
          a: (q) => {
            seen.push(q.text);
            return page();
          },
        },
        undefined,
        [{ id: "fixture", expand }],
      );
      const result = await engine.search(
        { query: "Original" },
        { providers: ["a"], llm: selection },
      );
      assert.deepEqual(seen, ["Original"]);
      assert.equal(result.metadata.expansion.status, "fallback");
      assert.equal(result.metadata.usage.modelInvocations, 1);
      assert.equal(
        result.metadata.usage.inputTokens,
        label === "malformed" ? 3 : null,
      );
      assert.equal(result.errors[0].code, code);
      assert.equal(result.errors[0].stage, "query-expansion");
      assert.ok(!JSON.stringify(result).includes("sensitive model diagnostic"));
    },
  );
}

test("a stalled model leaves time for the baseline search and late output is ignored", async () => {
  const clock = manualClock(),
    late = deferred();
  let signal;
  const seen = [];
  const engine = setup(
    {
      a: (q) => {
        seen.push(q.text);
        return page();
      },
    },
    clock,
    [
      {
        id: "fixture",
        expand: (_, ctx) => {
          signal = ctx.signal;
          return late.promise;
        },
      },
    ],
  );
  const pending = engine.search(
    { query: "Original" },
    { providers: ["a"], llm: selection, policy: { deadlineMs: 100 } },
  );
  await clock.advance(49);
  assert.equal(signal.aborted, false);
  await clock.advance(1);
  const result = await pending;
  assert.equal(signal.aborted, true);
  late.resolve({ queries: ["too late"] });
  await tick();
  assert.deepEqual(seen, ["Original"]);
  assert.equal(result.errors[0].code, "timeout");
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.usage.modelInvocations, 1);
});

test("caller cancellation stops expansion and suppresses provider dispatch", async () => {
  const controller = new AbortController();
  let providerCalls = 0;
  const engine = setup(
    {
      a: () => {
        providerCalls++;
        return page();
      },
    },
    undefined,
    [{ id: "fixture", expand: () => new Promise(() => {}) }],
  );
  const options = {
    providers: ["a"],
    signal: controller.signal,
    llm: selection,
  };
  const pending = engine.search({ query: "x" }, options);
  await tick();
  controller.abort("sensitive cancellation");
  const result = await pending;
  assert.equal(result.errors[0].code, "cancelled");
  assert.equal(result.metadata.usage.modelInvocations, 1);
  const preAborted = await engine.search({ query: "x" }, options);
  assert.equal(preAborted.metadata.usage.modelInvocations, 0);
  assert.equal(providerCalls, 0);
});

test("a retry of the original query consumes the expansion budget", async () => {
  const clock = manualClock(),
    seen = [];
  const engine = setup(
    {
      a: (q) => {
        seen.push(q.text);
        return seen.length === 1
          ? page([], null, [{ code: "unavailable", retryable: true }])
          : page();
      },
    },
    clock,
    [
      {
        id: "fixture",
        async expand() {
          return { queries: ["variant"] };
        },
      },
    ],
  );
  const pending = engine.search(
    { query: "original" },
    {
      providers: ["a"],
      llm: selection,
      policy: { requestBudget: 2, retries: 1 },
    },
  );
  await clock.advance(100);
  const result = await pending;
  assert.deepEqual(seen, ["original", "original"]);
  assert.equal(result.metadata.providers[0].stopReason, "budget");
  assert.equal(result.metadata.usage.retries, 1);
  assert.equal(result.metadata.usage.modelInvocations, 1);
});
