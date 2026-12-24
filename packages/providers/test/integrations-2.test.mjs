import test from "node:test";
import assert from "node:assert/strict";
import {
  createExaProvider,
  createGreenhouseProvider,
} from "@workspace/providers";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { load, query, now, deps } from "./integrations-helpers.mjs";

test("a small provider page size still finds eligible postings later on the same board", async () => {
  const original = load("greenhouse").jobs[0];
  const jobs = [{ ...original, id: 50, location: { name: "Paris" } }, original];
  let calls = 0;
  const registry = new ProviderRegistry();
  registry.register(
    createGreenhouseProvider(
      { boards: ["example"] },
      {
        now,
        fetch: async () => {
          calls++;
          return Response.json({ jobs });
        },
      },
    ),
  );
  const result = await new SearchEngine(registry).search(
    { query: query.text, filters: { locations: ["Paris"] } },
    {
      providers: ["greenhouse"],
      policy: { maxResults: 1, providerPageSize: 1, requestBudget: 2 },
    },
  );
  assert.equal(calls, 2);
  assert.equal(result.metadata.status, "complete");
  assert.deepEqual(
    result.opportunities.map((r) => r.job.sources[0].postingId),
    ["example:50"],
  );
});

test("Exa discovery deduplicates supported ATS posting paths across query variants", async () => {
  const registry = new ProviderRegistry();
  const slug = "example/12345678-1234-1234-1234-123456789abc";
  let calls = 0;
  registry.register(
    createExaProvider(
      {},
      {
        ...deps,
        fetch: async () => {
          calls++;
          return Response.json({
            results: ["jobs.lever.co", "jobs.ashbyhq.com"].map((host) => ({
              title: "Frontend Engineer",
              url:
                "https://" +
                host +
                "/" +
                slug +
                (calls === 1 ? "" : "/") +
                "?utm_source=test",
            })),
          });
        },
      },
    ),
  );
  const engine = new SearchEngine(registry, undefined, [
    {
      id: "fixture",
      async expand() {
        return { queries: ["frontend"] };
      },
    },
  ]);
  const result = await engine.search(
    { query: query.text },
    { providers: ["exa"], llm: { provider: "fixture", model: "fixture" } },
  );
  assert.equal(calls, 2);
  assert.equal(result.metadata.counts.valid, 4);
  assert.equal(result.metadata.counts.unique, 2);
});
