import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  assertAsyncProperty,
  createDeterministicClock,
  emptyUsage,
  makeSyntheticJob,
} from "./pbt-helpers.mjs";
import { arbProviderScript } from "./pbt-scheduler-helpers.mjs";

test("PBT scheduler: concurrency cap, per-provider budget, global budget, deadline, and usage accounting hold across randomized provider fleets", async () => {
  const arbScenario = fc.record({
    providers: fc.array(arbProviderScript, { minLength: 1, maxLength: 5 }),
    concurrency: fc.integer({ min: 1, max: 4 }),
    requestBudget: fc.integer({ min: 1, max: 5 }),
    totalRequestBudget: fc.option(fc.integer({ min: 1, max: 10 }), {
      nil: undefined,
    }),
    retries: fc.integer({ min: 0, max: 2 }),
    timeoutMs: fc.integer({ min: 40, max: 200 }),
    deadlineMs: fc.integer({ min: 120, max: 800 }),
  });

  await assertAsyncProperty(
    fc.asyncProperty(arbScenario, async (scenario) => {
      const clock = createDeterministicClock();
      const registry = new ProviderRegistry();
      let inFlight = 0;
      let peakInFlight = 0;
      let totalSimulatedDispatches = 0;
      const dispatchesByProvider = new Map();
      let dispatchedAfterDeadline = false;
      const deadlineAt = clock.monotonic() + scenario.deadlineMs;

      scenario.providers.forEach((spec, idx) => {
        const id = `prov-${idx}`;
        dispatchesByProvider.set(id, 0);
        const callCounts = new Map();

        const provider = {
          id,
          capabilities: { pagination: true, filters: [] },
          ...(spec.plannedScopes > 0
            ? {
                planExecution({ queries }) {
                  const base = queries[0];
                  const groups = Array.from(
                    { length: spec.plannedScopes },
                    (_, g) => `scope-${g}`,
                  );
                  return {
                    strategy: "pbt-scoped",
                    groups,
                    units: groups.map((group, g) => ({
                      id: `${id}-${group}`,
                      group,
                      priority: g % 2,
                      query: base,
                    })),
                  };
                },
              }
            : {}),
          async searchPage(_query, options) {
            if (clock.monotonic() >= deadlineAt) {
              dispatchedAfterDeadline = true;
            }
            inFlight++;
            peakInFlight = Math.max(peakInFlight, inFlight);
            totalSimulatedDispatches++;
            dispatchesByProvider.set(id, dispatchesByProvider.get(id) + 1);

            const unitKey = options.unit?.id ?? "plain";
            const seenCount = (callCounts.get(unitKey) ?? 0) + 1;
            callCounts.set(unitKey, seenCount);

            try {
              if (spec.latencyMs > 0) {
                await new Promise((resolve, reject) => {
                  if (options.signal.aborted) {
                    reject(options.signal.reason);
                    return;
                  }
                  const onAbort = () => {
                    clear();
                    reject(options.signal.reason);
                  };
                  const clear = clock.schedule(() => {
                    options.signal.removeEventListener("abort", onAbort);
                    resolve();
                  }, spec.latencyMs);
                  options.signal.addEventListener("abort", onAbort, {
                    once: true,
                  });
                });
              }

              if (spec.failureMode === "throw-once" && seenCount === 1) {
                throw new Error("simulated transient failure");
              }
              if (spec.failureMode === "unauthorized") {
                return {
                  opportunities: [],
                  nextCursor: null,
                  usage: emptyUsage(1),
                  errors: [
                    {
                      provider: id,
                      code: "unauthorized",
                      message: "bad key",
                      retryable: false,
                    },
                  ],
                };
              }
              if (spec.failureMode === "rate-limit-hard") {
                return {
                  opportunities: [],
                  nextCursor: "next-never-used",
                  usage: emptyUsage(1),
                  errors: [
                    {
                      provider: id,
                      code: "rate-limited",
                      message: "hard limit",
                      retryable: false,
                    },
                  ],
                };
              }
              if (spec.failureMode === "retryable-once" && seenCount === 1) {
                return {
                  opportunities: [],
                  nextCursor: null,
                  usage: emptyUsage(1),
                  errors: [
                    {
                      provider: id,
                      code: "unavailable",
                      message: "transient",
                      retryable: true,
                    },
                  ],
                };
              }
              if (spec.failureMode === "always-timeout") {
                return {
                  opportunities: [],
                  nextCursor: null,
                  usage: emptyUsage(1),
                  errors: [
                    {
                      provider: id,
                      code: "timeout",
                      message: "timed out",
                      retryable: true,
                    },
                  ],
                };
              }

              const pageIndex = options.cursor
                ? Number.parseInt(options.cursor.replace("p", ""), 10)
                : 1;
              const nextCursor =
                spec.failureMode === "repeated-cursor"
                  ? "stuck-cursor"
                  : pageIndex < spec.pages
                    ? `p${pageIndex + 1}`
                    : null;

              return {
                opportunities: [
                  makeSyntheticJob(id, `${id}-${unitKey}-${seenCount}`),
                ],
                nextCursor,
                usage: emptyUsage(1),
                errors: [],
              };
            } finally {
              inFlight--;
            }
          },
        };
        registry.register(provider);
      });

      const engine = new SearchEngine(registry, clock);
      const ids = scenario.providers.map((_, idx) => `prov-${idx}`);
      const policy = {
        concurrency: scenario.concurrency,
        requestBudget: scenario.requestBudget,
        retries: scenario.retries,
        retryJitterRatio: 0,
        timeoutMs: scenario.timeoutMs,
        deadlineMs: scenario.deadlineMs,
        ...(scenario.totalRequestBudget !== undefined
          ? { totalRequestBudget: scenario.totalRequestBudget }
          : {}),
      };

      const result = await clock.driveUntilSettled(
        engine.search({ query: "Engineer" }, { providers: ids, policy }),
      );

      // 1. Concurrency cap never exceeded & zero leaked in-flight tasks.
      assert.ok(
        peakInFlight <= scenario.concurrency,
        `Peak concurrency ${peakInFlight} exceeded limit ${scenario.concurrency}`,
      );
      assert.equal(inFlight, 0, "All in-flight tasks must settle");

      // 2. Global request budget never exceeded.
      if (scenario.totalRequestBudget !== undefined) {
        assert.ok(
          totalSimulatedDispatches <= scenario.totalRequestBudget,
          `Total dispatches ${totalSimulatedDispatches} exceeded totalRequestBudget ${scenario.totalRequestBudget}`,
        );
      }

      // 3. Per-provider request budget never exceeded & usage accounting matches.
      for (const exec of result.metadata.providers) {
        const simulated = dispatchesByProvider.get(exec.provider);
        assert.ok(
          simulated <= scenario.requestBudget,
          `Provider ${exec.provider} dispatches ${simulated} > budget ${scenario.requestBudget}`,
        );
        assert.equal(
          exec.attempts,
          simulated,
          `Execution attempts (${exec.attempts}) must equal simulated dispatches (${simulated}) for ${exec.provider}`,
        );
        assert.equal(
          exec.usage.requests,
          simulated,
          `Reported usage.requests (${exec.usage.requests}) must match simulated dispatches (${simulated}) for ${exec.provider}`,
        );
      }
      assert.equal(
        result.metadata.usage.requests,
        totalSimulatedDispatches,
        "Aggregated usage.requests must equal total simulated dispatches",
      );

      // 4. No upstream call starts at or after global deadline.
      assert.equal(
        dispatchedAfterDeadline,
        false,
        "No upstream request may be dispatched after deadline",
      );
    }),
    { seedOffset: 101, numRuns: 60 },
  );
});
