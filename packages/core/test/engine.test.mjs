import assert from "node:assert/strict";
import test from "node:test";
import {
  usage,
  page,
  job,
  setup,
  run,
  deferred,
  tick,
  manualClock,
  limited,
} from "./engine-helpers.mjs";

test("planning validates before dispatch, selects explicitly and pushes supported filters", async () => {
  let calls = 0;
  const engine = setup({
    a: () => {
      calls++;
      return page();
    },
  });
  const plan = engine.plan(
    { query: " eng ", filters: { remote: false, language: "en" } },
    { providers: ["a", "a"] },
  );
  assert.deepEqual(plan.providers, [
    { id: "a", queries: [{ text: "eng", filters: { remote: false } }] },
  ]);
  await assert.rejects(run(engine, []));
  await assert.rejects(run(engine, ["other"]));
  await assert.rejects(run(engine, ["a"], { retries: -1 }));
  assert.equal(calls, 0);
});

test("bounded FIFO page dispatch admits each provider before continuation", async () => {
  const gate = deferred();
  const calls = [];
  let active = 0,
    peak = 0;
  const adapter = (id) => async (_, ctx) => {
    calls.push([id, ctx.cursor]);
    active++;
    peak = Math.max(peak, active);
    if (!ctx.cursor) await gate.promise;
    active--;
    return page([], id === "a" && !ctx.cursor ? "2" : null);
  };
  const search = run(
    setup({ c: adapter("c"), b: adapter("b"), a: adapter("a") }),
    ["c", "a", "b"],
    { concurrency: 2 },
  );
  await tick();
  assert.deepEqual(calls, [
    ["a", null],
    ["b", null],
  ]);
  gate.resolve();
  const result = await search;
  assert.deepEqual(calls, [
    ["a", null],
    ["b", null],
    ["c", null],
    ["a", "2"],
  ]);
  assert.equal(peak, 2);
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.usage.requests, 4);
});

test("deadline detaches an uncooperative adapter and preserves earlier pages", async () => {
  const time = manualClock();
  let hangingSignal;
  const engine = setup(
    {
      a: (_, ctx) => {
        if (!ctx.cursor) return page([job("a", "1")], "2");
        hangingSignal = ctx.signal;
        return new Promise(() => {});
      },
      b: () => page(),
    },
    time,
  );
  const result = run(engine, ["a", "b"], { deadlineMs: 50, timeoutMs: 500 });
  await time.advance(50);
  const outcome = await result;
  assert.equal(hangingSignal.aborted, true);
  assert.equal(outcome.metadata.status, "partial");
  assert.equal(outcome.opportunities.length, 1);
  assert.equal(outcome.metadata.providers[0].stopReason, "deadline");
});

test("rate-limit backoff honors retry-after and counts attempts and usage", async () => {
  const time = manualClock();
  let calls = 0;
  const engine = setup(
    {
      a: () =>
        ++calls === 1 ? page([], null, [limited]) : page([job("a", "1")]),
    },
    time,
  );
  const pending = run(engine, ["a"]);
  await time.advance(499);
  assert.equal(calls, 1);
  await time.advance(1);
  const result = await pending;
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.providers[0].attempts, 2);
  assert.equal(result.metadata.usage.requests, 2);
  assert.equal(result.metadata.usage.retries, 1);
});

test("cancellation during backoff prevents retry and redacts failure details", async () => {
  const time = manualClock();
  const controller = new AbortController();
  let calls = 0;
  const engine = setup(
    {
      a: () => {
        calls++;
        return page([], null, [limited]);
      },
    },
    time,
  );
  const pending = engine.search(
    { query: "x" },
    { providers: ["a"], signal: controller.signal },
  );
  await tick();
  controller.abort("secret");
  const result = await pending;
  assert.equal(result.metadata.providers[0].stopReason, "cancelled");
  assert.equal(calls, 1);
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("non-cooperative attempt times out; independent success and invalid rows survive", async () => {
  const time = manualClock();
  const request = run(
    setup(
      { a: () => new Promise(() => {}), b: () => page([null, job("b", "2")]) },
      time,
    ),
    ["a", "b"],
    { timeoutMs: 20, retries: 0 },
  );
  await time.advance(20);
  const result = await request;
  assert.equal(result.metadata.status, "partial");
  assert.deepEqual(
    result.errors.map((e) => e.code),
    ["timeout", "invalid-response"],
  );
  assert.equal(result.metadata.counts.retrieved, 2);
  assert.equal(result.metadata.counts.valid, 1);
});

test("budget, repeated cursors, exceptions and invalid envelopes terminate independently", async () => {
  const engine = setup({
    a: () => page([], "next"),
    b: () => page([], "next"),
    c: () => {
      throw Error("secret");
    },
    d: () => ({}),
  });
  const result = await run(engine, ["a", "b", "c", "d"], {
    providerBudgets: { a: 1 },
    retries: 0,
  });
  assert.deepEqual(
    result.metadata.providers.map((p) => p.stopReason),
    ["budget", "repeated-cursor", "error", "error"],
  );
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("a retry delay beyond the deadline and a pre-aborted search make no extra calls", async () => {
  const time = manualClock();
  let calls = 0;
  const engine = setup(
    {
      a: () => {
        calls++;
        return page([], null, [limited]);
      },
    },
    time,
  );
  const first = await run(engine, ["a"], { deadlineMs: 400 });
  assert.equal(first.metadata.providers[0].stopReason, "deadline");
  const second = await engine.search(
    { query: "x" },
    { providers: ["a"], signal: AbortSignal.abort() },
  );
  assert.equal(second.metadata.providers[0].attempts, 0);
  assert.equal(second.metadata.status, "failed");
  assert.equal(calls, 1);
});

test("totalRequestBudget caps dispatches across all providers and timeout after dispatch counts request with unknown cost", async () => {
  const time = manualClock();
  let callsA = 0,
    callsB = 0;
  const engine = setup(
    {
      a: () => {
        callsA++;
        return {
          ...page([job("a", String(callsA))], "p" + callsA),
          usage: { ...usage, reportedCost: { amount: 0, currency: "USD" } },
        };
      },
      b: () => {
        callsB++;
        return new Promise(() => {});
      },
    },
    time,
  );
  const pending = run(engine, ["a", "b"], {
    totalRequestBudget: 2,
    requestBudget: 5,
    timeoutMs: 20,
    retries: 0,
  });
  await time.advance(20);
  const result = await pending;
  assert.equal(callsA + callsB, 2);
  assert.equal(result.metadata.usage.requests, 2);
  // Confirmed zero from provider A + unknown cost from timed-out provider B must yield unknown (null) total cost.
  assert.equal(result.metadata.usage.reportedCost, null);
  assert.equal(result.metadata.providers[0].stopReason, "budget");
});

test("retry jitter adds deterministic bounded delay and cancellation wakes queued tasks immediately", async () => {
  const time = { ...manualClock(), random: () => 0.5 };
  let calls = 0;
  const engine = setup(
    {
      a: () =>
        ++calls === 1
          ? page([], null, [
              {
                provider: "a",
                code: "unavailable",
                message: "temp",
                retryable: true,
              },
            ])
          : page([job("a", "1")]),
    },
    time,
  );
  const pending = run(engine, ["a"], { retryJitterRatio: 0.5, retries: 1 });
  // Base 100ms + 50% * 0.5 = 125ms
  await time.advance(124);
  assert.equal(calls, 1);
  await time.advance(1);
  const outcome = await pending;
  assert.equal(outcome.metadata.status, "complete");
  assert.equal(calls, 2);

  // Queued cancellation test
  const gate = deferred();
  const controller = new AbortController();
  let startedB = false;
  const engine2 = setup({
    a: () => gate.promise,
    b: () => {
      startedB = true;
      return page();
    },
  });
  const queued = engine2.search(
    { query: "x" },
    {
      providers: ["a", "b"],
      policy: { concurrency: 1 },
      signal: controller.signal,
    },
  );
  await tick();
  controller.abort();
  const cancelled = await queued;
  assert.equal(startedB, false);
  assert.equal(cancelled.metadata.providers[1].stopReason, "cancelled");
});

test("execution status distinguishes skipped providers, missing credentials (unauthorized), and complete zero-match searches", async () => {
  const engine = setup({
    a: () => page([job("a", "1")]),
    b: () => page([job("b", "2")]),
    c: () =>
      page([], null, [
        {
          provider: "c",
          code: "unauthorized",
          message: "missing key",
          retryable: false,
        },
      ]),
  });

  // With totalRequestBudget=1 and concurrency=1, provider b is skipped before execution (attempts=0 -> status="skipped").
  const budgetSkipped = await run(engine, ["a", "b"], {
    concurrency: 1,
    totalRequestBudget: 1,
  });
  assert.equal(budgetSkipped.metadata.status, "partial");
  assert.equal(budgetSkipped.metadata.providers[0].status, "complete");
  assert.equal(budgetSkipped.metadata.providers[1].status, "skipped");
  assert.equal(budgetSkipped.metadata.providers[1].attempts, 0);
  assert.equal(budgetSkipped.metadata.providers[1].stopReason, "budget");

  // Missing credentials report stopReason="unauthorized".
  const unauth = await run(engine, ["c"]);
  assert.equal(unauth.metadata.status, "failed");
  assert.equal(unauth.metadata.providers[0].stopReason, "unauthorized");

  // Complete search with zero matching opportunities returns status="complete".
  const zeroMatch = await run(
    engine,
    ["a"],
    {},
    { includeKeywords: ["NonExistentKeywordXYZ"] },
  );
  assert.equal(zeroMatch.metadata.status, "complete");
  assert.equal(zeroMatch.opportunities.length, 0);
});
