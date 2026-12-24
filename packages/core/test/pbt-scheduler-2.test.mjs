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

test("PBT scheduler: cancelled search stops dispatching new upstream requests and healthy providers survive sibling failures", async () => {
  const arbCancelScenario = fc.record({
    cancelAfterCalls: fc.integer({ min: 0, max: 3 }),
    failingProviders: fc.integer({ min: 1, max: 2 }),
    healthyProviders: fc.integer({ min: 1, max: 2 }),
    isPlanned: fc.boolean(),
  });

  await assertAsyncProperty(
    fc.asyncProperty(arbCancelScenario, async (scenario) => {
      const clock = createDeterministicClock();
      const registry = new ProviderRegistry();
      const controller = new AbortController();
      let calls = 0;
      let callsAfterAbort = 0;

      if (scenario.cancelAfterCalls === 0) {
        controller.abort(new Error("pre-aborted"));
      }

      const ids = [];
      for (let i = 0; i < scenario.healthyProviders; i++) {
        const id = `healthy-${i}`;
        ids.push(id);
        registry.register({
          id,
          capabilities: { pagination: true, filters: [] },
          ...(scenario.isPlanned
            ? {
                planExecution({ queries }) {
                  return {
                    strategy: "pbt-cancel",
                    groups: ["g1", "g2"],
                    units: [
                      {
                        id: `${id}-1`,
                        group: "g1",
                        priority: 0,
                        query: queries[0],
                      },
                      {
                        id: `${id}-2`,
                        group: "g2",
                        priority: 0,
                        query: queries[0],
                      },
                    ],
                  };
                },
              }
            : {}),
          async searchPage(_q, options) {
            if (controller.signal.aborted) callsAfterAbort++;
            calls++;
            if (calls === scenario.cancelAfterCalls) {
              controller.abort(new Error("mid-flight cancel"));
            }
            return {
              opportunities: [
                makeSyntheticJob(id, `${id}-${options.cursor ?? "1"}-${calls}`),
              ],
              nextCursor: options.cursor ? null : "page-2",
              usage: emptyUsage(1),
              errors: [],
            };
          },
        });
      }

      for (let i = 0; i < scenario.failingProviders; i++) {
        const id = `failing-${i}`;
        ids.push(id);
        registry.register({
          id,
          capabilities: { pagination: false, filters: [] },
          async searchPage() {
            if (controller.signal.aborted) callsAfterAbort++;
            throw new Error("provider outage");
          },
        });
      }

      const engine = new SearchEngine(registry, clock);
      const result = await clock.driveUntilSettled(
        engine.search(
          { query: "Engineer" },
          {
            providers: ids,
            signal: controller.signal,
            policy: {
              concurrency: 1,
              requestBudget: 4,
              retries: 0,
              deadlineMs: 5_000,
            },
          },
        ),
      );

      assert.equal(
        callsAfterAbort,
        0,
        "Aborted search must never start new upstream provider calls",
      );
      if (scenario.cancelAfterCalls === 0) {
        assert.equal(calls, 0);
        assert.equal(result.opportunities.length, 0);
      }
      // Without cancellation (or after at least one healthy call), sibling failure must not discard healthy jobs.
      if (scenario.cancelAfterCalls >= 2) {
        assert.ok(
          result.opportunities.length >= 1,
          "Healthy provider opportunities must not be discarded by sibling failures",
        );
      }
    }),
    { seedOffset: 102, numRuns: 50 },
  );
});
