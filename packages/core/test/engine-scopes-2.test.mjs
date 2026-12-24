import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { page, job } from "./engine-helpers.mjs";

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
