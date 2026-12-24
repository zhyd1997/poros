import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  emptyUsage,
  createVirtualClock,
  makeOpportunity,
} from "./characterization-engine-helpers.mjs";

test("optional provider follow-ups respect shared caps, preliminary relevance and deadline", async () => {
  const registry = new ProviderRegistry();
  const clock = createVirtualClock();
  const calls = [];
  const policy = {
    maxRequests: 2,
    maxCandidates: 5,
    timeoutMs: 3000,
    accepts: () => true,
  };
  const seed = "https://example.org/careers";
  const page = {
    usage: emptyUsage(),
    errors: [],
    nextCursor: null,
    opportunities: [],
  };
  const candidate = (id) =>
    makeOpportunity("jobs", id, { publishedAt: null, applicationUrl: null });
  registry.register({
    id: "jobs",
    capabilities: { pagination: false, filters: [] },
    discovery: policy,
    enrichment: policy,
    planExecution: ({ queries }) => ({
      units: [{ id: "a", query: queries[0] }],
    }),
    async searchPage(_query, { followUp, timeoutMs, limit }) {
      calls.push({ followUp, timeoutMs, limit });
      if (!followUp)
        return {
          ...page,
          seeds: [seed, seed],
          opportunities: [
            candidate(1),
            candidate(2),
            { ...candidate(3), listingAvailability: "closed" },
          ],
        };
      if (followUp.kind === "discovery")
        return {
          ...page,
          seeds: ["https://example.org/jobs"],
          opportunities: [candidate(4)],
        };
      return {
        ...page,
        observations: followUp.urls.map((url) => ({
          url,
          fields: {
            publishedAt: "2026-12-09T04:00:00Z",
            applicationUrl: url + "/apply",
            company: "Unverified",
          },
        })),
      };
    },
  });
  const result = await new SearchEngine(registry, clock).search(
    { query: "Engineer", filters: { publishedFrom: "2026-12-08T00:00:00Z" } },
    {
      providers: ["jobs"],
      policy: {
        providerPageSize: 3,
        timeoutMs: 2000,
        deadlineMs: 1500,
        totalRequestBudget: 3,
      },
    },
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[1].followUp, { kind: "discovery", urls: [seed] });
  assert.equal(calls[2].timeoutMs, 1500);
  assert.equal(calls[2].followUp.urls.length, 3);
  assert.equal(result.metadata.usage.requests, 3);
  assert.equal(result.metadata.counts.valid, 4);
  assert.equal(result.opportunities.length, 3);
  for (const { job } of result.opportunities) {
    assert.equal(job.company, "Acme");
    assert.equal(job.fieldStates.applicationUrl, "inferred");
    assert.equal(job.publishedWindow.precision, "exact");
  }
});
