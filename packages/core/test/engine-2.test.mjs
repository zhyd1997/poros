import assert from "node:assert/strict";
import test from "node:test";
import {
  page,
  job,
  setup,
  run,
  deferred,
  tick,
  manualClock,
} from "./engine-helpers.mjs";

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
