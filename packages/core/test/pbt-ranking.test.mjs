import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  arbFieldState,
  assertAsyncProperty,
  createDeterministicClock,
  emptyUsage,
  makeSyntheticJob,
} from "./pbt-helpers.mjs";

const arbJobForRanking = fc.record({
  id: fc.integer({ min: 1, max: 50000 }),
  title: fc.constantFrom(
    "TypeScript Engineer",
    "Senior Backend Developer",
    "Staff Distributed Systems Engineer",
    "Platform Architect",
    "Fullstack React Node Engineer",
  ),
  company: fc.option(fc.constantFrom("Acme", "Globex", "Initech"), {
    nil: null,
  }),
  locations: fc.option(
    fc.constantFrom(["Berlin"], ["Remote"], ["London, UK"], ["Tokyo"]),
    { nil: null },
  ),
  remoteEligible: fc.option(fc.boolean(), { nil: null }),
  requiredSkills: fc.option(
    fc.subarray(["TypeScript", "Node", "Go", "Rust", "SQL"], { minLength: 1 }),
    { nil: null },
  ),
  publishedAt: fc.option(
    fc.constantFrom(
      "2026-12-10T10:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
      "2026-10-15T12:00:00.000Z",
    ),
    { nil: null },
  ),
  remoteState: arbFieldState,
  publishedState: arbFieldState,
  skillsState: arbFieldState,
});

const arbPreferences = fc.record({
  mode: fc.constantFrom("augment", "replace"),
  skills: fc.option(
    fc.subarray(["TypeScript", "Go", "Rust"], { minLength: 1 }),
    { nil: undefined },
  ),
  remote: fc.option(fc.boolean(), { nil: undefined }),
  preferRecent: fc.option(fc.boolean(), { nil: undefined }),
  preferQueryRelevance: fc.option(fc.boolean(), { nil: undefined }),
  weights: fc.option(
    fc.record(
      {
        queryRelevance: fc.double({ min: 0.01, max: 10, noNaN: true }),
        recency: fc.double({ min: 0.01, max: 10, noNaN: true }),
      },
      { requiredKeys: [] },
    ),
    { nil: undefined },
  ),
});

test("PBT ranking: finite bounded scores, valid contributions, determinism, immutability, and safe handling of missing/unknown/conflicting fields", async () => {
  const arbScenario = fc.record({
    query: fc.constantFrom(
      "TypeScript Engineer",
      "Distributed Systems",
      "Backend",
      "Rust",
    ),
    jobs: fc.array(arbJobForRanking, { minLength: 1, maxLength: 10 }),
    preferences: arbPreferences,
    unknownPolicy: fc.constantFrom("strict", "confirmed-only", "include"),
  });

  await assertAsyncProperty(
    fc.asyncProperty(arbScenario, async (scenario) => {
      const jobs = scenario.jobs.map((spec, idx) =>
        makeSyntheticJob("rank-pbt", `${spec.id}-${idx}`, {
          title: spec.title,
          company: spec.company,
          locations: spec.locations,
          remoteEligible: spec.remoteEligible,
          requiredSkills: spec.requiredSkills,
          publishedAt: spec.publishedAt,
          fieldStates: {
            remoteEligible: spec.remoteState,
            publishedAt: spec.publishedState,
            requiredSkills: spec.skillsState,
          },
        }),
      );

      // Snapshot original objects to verify immutability.
      const beforeSnapshot = JSON.stringify(jobs);

      const runOnce = async () => {
        const clock = createDeterministicClock(
          Date.parse("2026-12-10T12:00:00.000Z"),
        );
        const registry = new ProviderRegistry();
        registry.register({
          id: "rank-pbt",
          capabilities: { pagination: false, filters: [] },
          async searchPage() {
            return {
              opportunities: jobs,
              nextCursor: null,
              usage: emptyUsage(1),
              errors: [],
            };
          },
        });
        const engine = new SearchEngine(registry, clock);
        return engine.search(
          {
            query: scenario.query,
            filters: { unknownPolicy: scenario.unknownPolicy },
            preferences: scenario.preferences,
          },
          { providers: ["rank-pbt"], policy: { maxResults: 50 } },
        );
      };

      const first = await runOnce();
      const second = await runOnce();

      // 1. Original input objects must not be mutated.
      assert.equal(
        JSON.stringify(jobs),
        beforeSnapshot,
        "Ranking must never mutate original JobOpportunity objects",
      );

      // 2. Identical input + reference time yields deterministic ranked output.
      assert.deepEqual(first.opportunities, second.opportunities);

      // 3. Scores and contributions are finite and bounded in [0, 1], ordered descending.
      for (let i = 0; i < first.opportunities.length; i++) {
        const entry = first.opportunities[i];
        assert.ok(
          Number.isFinite(entry.score) && entry.score >= 0 && entry.score <= 1,
          `Invalid ranking score: ${entry.score}`,
        );
        const seenCriteria = new Set();
        for (const c of entry.contributions) {
          assert.ok(
            !seenCriteria.has(c.criterion),
            `Duplicate criterion "${c.criterion}"`,
          );
          seenCriteria.add(c.criterion);
          assert.ok(
            Number.isFinite(c.score) && c.score >= 0 && c.score <= 1,
            `Invalid contribution score for ${c.criterion}: ${c.score}`,
          );
          if (c.weight !== undefined) {
            assert.ok(
              Number.isFinite(c.weight) && c.weight > 0,
              `Invalid contribution weight for ${c.criterion}: ${c.weight}`,
            );
          }
        }
        if (i > 0) {
          const prev = first.opportunities[i - 1];
          assert.ok(
            prev.score >= entry.score,
            `Ranking must be non-increasing (${prev.score} < ${entry.score})`,
          );
          if (
            prev.score === entry.score &&
            prev.matchStatus !== entry.matchStatus
          ) {
            assert.equal(
              prev.matchStatus,
              "confirmed",
              "On tied scores, confirmed matchStatus must precede uncertain",
            );
          }
        }
      }
    }),
    { seedOffset: 301, numRuns: 60 },
  );
});

test("PBT ranking: identical-score tie-breaking is strictly deterministic regardless of input permutation", async () => {
  await assertAsyncProperty(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 6 }),
      fc.integer({ min: 0, max: 1000 }),
      async (count, shuffleSeed) => {
        const baseJobs = Array.from({ length: count }, (_, idx) =>
          makeSyntheticJob("tie-src", `job-${idx}`, {
            title: "Backend Engineer",
            company: "Acme",
            url: `https://boards.greenhouse.io/acme/jobs/${100 + idx}`,
          }),
        );
        const reversed = [...baseJobs].reverse();
        const rotated = [
          ...baseJobs.slice(shuffleSeed % count),
          ...baseJobs.slice(0, shuffleSeed % count),
        ];

        const rankList = async (list) => {
          const clock = createDeterministicClock(
            Date.parse("2026-12-10T12:00:00.000Z"),
          );
          const registry = new ProviderRegistry();
          registry.register({
            id: "tie-src",
            capabilities: { pagination: false, filters: [] },
            async searchPage() {
              return {
                opportunities: list,
                nextCursor: null,
                usage: emptyUsage(1),
                errors: [],
              };
            },
          });
          const engine = new SearchEngine(registry, clock);
          const res = await engine.search(
            { query: "Backend Engineer" },
            { providers: ["tie-src"] },
          );
          return res.opportunities.map((o) => o.job.sources[0].postingId);
        };

        const orderA = await rankList(baseJobs);
        const orderB = await rankList(reversed);
        const orderC = await rankList(rotated);
        assert.deepEqual(orderA, orderB);
        assert.deepEqual(orderA, orderC);
      },
    ),
    { seedOffset: 302, numRuns: 40 },
  );
});
