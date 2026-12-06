import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderRegistry,
  SearchEngine,
  createDirectProviderExecutor,
  createExecutorBackedProvider,
  jobOpportunitySchema,
} from "../dist/index.js";

function sampleJob(provider, title, id) {
  return jobOpportunitySchema.parse({
    title,
    company: "Acme",
    excerpt: "TypeScript role",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-01-01T00:00:00Z",
    applicationUrl: "https://example.invalid/jobs/" + id,
    visaSponsorship: null,
    timezones: null,
    seniority: null,
    sources: [
      {
        provider,
        url: "https://example.invalid/jobs/" + id,
        postingId: String(id),
        retrievedAt: "2026-01-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
}

test("createDirectProviderExecutor and createExecutorBackedProvider preserve search, planning, and abort semantics", async () => {
  const directRegistry = new ProviderRegistry();
  const seenUnits = [];
  directRegistry.register({
    id: "alpha",
    capabilities: { pagination: true, filters: ["remote"] },
    planExecution({ queries }) {
      return {
        strategy: "per-scope",
        groups: ["ats", "job-boards"],
        units: [
          { id: "u-ats", group: "ats", query: queries[0] },
          { id: "u-boards", group: "job-boards", query: queries[0] },
        ],
      };
    },
    async searchPage(_query, ctx) {
      ctx.signal.throwIfAborted();
      seenUnits.push(ctx.unit?.group ?? null);
      return {
        opportunities: [
          sampleJob(
            "alpha",
            "Frontend Engineer " + (ctx.unit?.group ?? "default"),
            ctx.unit?.id ?? "0",
          ),
        ],
        nextCursor: null,
        errors: [],
        usage: {
          requests: 1,
          retries: 0,
          modelInvocations: 0,
          inputTokens: null,
          outputTokens: null,
          reportedCost: null,
          estimatedCost: null,
        },
      };
    },
  });

  const executor = createDirectProviderExecutor(directRegistry, {
    now: () => 100,
  });
  const directResult = await executor.execute(
    {
      provider: "alpha",
      operation: "search",
      input: {
        query: { text: "Frontend", filters: { remote: true } },
        cursor: null,
        limit: 10,
        unit: { id: "u-ats", group: "ats" },
      },
    },
    { signal: new AbortController().signal, requestId: "req-1" },
  );
  assert.equal(directResult.provider, "alpha");
  assert.equal(directResult.operation, "search");
  assert.equal(directResult.metadata.requestId, "req-1");
  assert.equal(directResult.data.opportunities.length, 1);

  const directProvider = directRegistry.get("alpha");
  const wrappedRegistry = new ProviderRegistry();
  wrappedRegistry.register(
    createExecutorBackedProvider(
      {
        id: directProvider.id,
        capabilities: directProvider.capabilities,
        planExecution: directProvider.planExecution,
      },
      executor,
    ),
  );

  seenUnits.length = 0;
  const engine = new SearchEngine(wrappedRegistry);
  const result = await engine.search(
    { query: "Frontend", filters: { remote: true } },
    { providers: ["alpha"] },
  );
  assert.equal(result.metadata.status, "complete");
  assert.deepEqual(seenUnits, ["ats", "job-boards"]);
  assert.equal(result.opportunities.length, 2);
});
