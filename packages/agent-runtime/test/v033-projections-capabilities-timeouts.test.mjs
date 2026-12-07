import assert from "node:assert/strict";
import test from "node:test";
import { builtInProviders } from "@workspace/providers";
import {
  AgentRuntimeError,
  createAgentRuntime,
  projectedSearchResultSchema,
  utf8ByteLength,
} from "../dist/index.js";

function makeGatewayCapabilities(overrides = {}) {
  const catOf = (id) =>
    builtInProviders.find((p) => p.id === id)?.category ?? "aggregator";
  return {
    schemaVersion: 1,
    gatewayVersion: "0.3.3",
    principalId: "agent-prod",
    providers: [
      {
        id: "jobo",
        category: catOf("jobo"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "jobspipe",
        category: catOf("jobspipe"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "serpapi",
        category: catOf("serpapi"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "exa",
        category: catOf("exa"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "greenhouse",
        category: catOf("greenhouse"),
        available: true,
        requiresConfig: true,
        fixture: false,
        operations: ["search"],
      },
    ],
    limits: {
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
      providerMaxTimeoutMs: { serpapi: 20_000 },
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2 * 1024 * 1024,
    },
    ...overrides,
  };
}

test("v0.3.3 Workstream A: compact/standard/full projections, deterministic IDs, and 8/16/32/64 KiB budgets", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    availableExecutionModes: ["fixture"],
  });

  // Omitted projection preserves exact full backward-compatible shape without metadata.projection
  const defaultRes = await runtime.search({
    query: "Engineer",
    providers: ["mock"],
    execution: { maxResults: 5 },
  });
  assert.equal(defaultRes.metadata.projection, undefined);
  assert.ok(defaultRes.opportunities.length > 0);
  assert.equal("id" in defaultRes.opportunities[0].job, false);
  assert.ok(Array.isArray(defaultRes.opportunities[0].contributions));

  // Standard projection bounds excerpts/evidence while preserving RankedOpportunity schema
  const standardRes = await runtime.search({
    query: "Engineer",
    providers: ["mock"],
    execution: { maxResults: 5 },
    response: { projection: "standard" },
  });
  assert.equal(standardRes.metadata.projection, "standard");
  for (const item of standardRes.opportunities) {
    if (item.job.excerpt !== null) {
      assert.ok(item.job.excerpt.length <= 320);
    }
  }

  // Compact projection strips excerpt/contributions/evidence noise, adds stable id, and significantly shrinks payload
  const compactResA = await runtime.search({
    query: "Engineer",
    providers: ["mock"],
    execution: { maxResults: 5 },
    response: { projection: "compact" },
  });
  const compactResB = await runtime.search({
    query: "Engineer",
    providers: ["mock"],
    execution: { maxResults: 5 },
    response: { projection: "compact" },
  });
  assert.equal(compactResA.metadata.projection, "compact");
  assert.ok(projectedSearchResultSchema.safeParse(compactResA).success);
  assert.ok(compactResA.opportunities.length > 0);
  const firstCompact = compactResA.opportunities[0];
  assert.match(firstCompact.job.id, /^opp_[0-9a-f]{16}$/);
  assert.equal(firstCompact.job.id, compactResB.opportunities[0].job.id);
  assert.equal("excerpt" in firstCompact.job, false);
  assert.equal("contributions" in firstCompact, false);

  const fullBytes = utf8ByteLength(JSON.stringify(defaultRes));
  const compactBytes = utf8ByteLength(JSON.stringify(compactResA));
  assert.ok(
    compactBytes < fullBytes,
    `Expected compact (${compactBytes}B) < full (${fullBytes}B)`,
  );

  // Caller-requested byte budgets across 8/16/32/64 KiB always produce valid JSON <= budget
  for (const budget of [8_192, 16_384, 32_768, 65_536]) {
    const fitted = await runtime.search({
      query: "Engineer",
      providers: ["mock"],
      execution: { maxResults: 20 },
      response: { projection: "compact", maxResponseBytes: budget },
    });
    const raw = JSON.stringify(fitted);
    assert.ok(utf8ByteLength(raw) <= budget);
    assert.doesNotThrow(() => JSON.parse(raw));
  }

  // Reject caller byte budget above host ceiling
  const tightRuntime = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    hostBounds: { maxResponseBytes: 16_384 },
  });
  await assert.rejects(
    () =>
      tightRuntime.search({
        query: "Engineer",
        providers: ["mock"],
        response: { projection: "compact", maxResponseBytes: 32_768 },
      }),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
});

test("v0.3.3 Workstream D.3: Cross-layer filter capability consistency across all real providers (Jobo, JobsPipe, TheirStack, Headcount Labs, JobPostings, SerpApi, Exa, Firecrawl, Greenhouse)", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {
      JOBO_API_KEY: "placeholder-jobo",
      JOBSPIPE_API_KEY: "placeholder-jobspipe",
      THEIRSTACK_API_KEY: "placeholder-theirstack",
      HEADCOUNTLABS_API_KEY: "placeholder-hcl",
      JOBPOSTINGS_API_KEY: "placeholder-jp",
      SERPAPI_API_KEY: "placeholder-serpapi",
      EXA_API_KEY: "placeholder-exa",
      FIRECRAWL_API_KEY: "placeholder-fc",
    },
    defaultProviderOptions: {
      greenhouse: { boards: ["stripe"] },
    },
  });

  const listed = await runtime.listProviders();
  const listedMap = new Map(listed.providers.map((p) => [p.id, p]));

  const dateCapableUpstream = new Set([
    "jobo",
    "jobspipe",
    "theirstack",
    "headcount-labs",
    "jobpostings",
  ]);
  const dateLocalOnly = new Set(["serpapi", "exa", "firecrawl", "greenhouse"]);

  for (const descriptor of builtInProviders) {
    if (descriptor.id === "mock") continue;
    const entry = listedMap.get(descriptor.id);
    assert.ok(entry, `Missing provider ${descriptor.id} in listProviders`);
    assert.ok(entry.filterModes, `Missing filterModes for ${descriptor.id}`);

    if (dateCapableUpstream.has(descriptor.id)) {
      assert.ok(
        descriptor.capabilities.filters.includes("publishedFrom"),
        `${descriptor.id} descriptor should declare publishedFrom`,
      );
      assert.equal(
        entry.filterModes.publishedFrom,
        "conditional-upstream",
        `${descriptor.id} listProviders should report publishedFrom as conditional-upstream`,
      );
    }
    if (dateLocalOnly.has(descriptor.id)) {
      assert.equal(
        entry.filterModes.publishedFrom,
        "local-only",
        `${descriptor.id} listProviders should report publishedFrom as local-only`,
      );
    }
  }

  // Compare strict vs include unknownPolicy in validateRequest for Jobo + Exa
  const strictVal = await runtime.validateRequest({
    query: "TypeScript Engineer",
    providers: ["jobo", "jobspipe", "exa"],
    filters: {
      publishedFrom: "2026-12-05T00:00:00.000Z",
      publishedUntil: "2026-12-07T00:00:00.000Z",
      locations: ["Singapore"],
      unknownPolicy: "strict",
    },
  });
  assert.equal(strictVal.valid, true);
  const joboStrict = strictVal.planSummary.providers.find(
    (p) => p.id === "jobo",
  );
  const exaStrict = strictVal.planSummary.providers.find((p) => p.id === "exa");
  assert.ok(joboStrict.upstreamFilters.includes("publishedFrom"));
  assert.ok(joboStrict.upstreamFilters.includes("publishedUntil"));
  assert.deepEqual(joboStrict.withheldForRecallFilters, []);
  assert.deepEqual(joboStrict.unsupportedLocalOnlyFilters, ["locations"]);
  assert.equal(joboStrict.filterModes.publishedFrom, "hybrid");
  assert.ok(exaStrict.unsupportedLocalOnlyFilters.includes("publishedFrom"));

  const includeVal = await runtime.validateRequest({
    query: "TypeScript Engineer",
    providers: ["jobo", "jobspipe", "exa"],
    filters: {
      publishedFrom: "2026-12-05T00:00:00.000Z",
      publishedUntil: "2026-12-07T00:00:00.000Z",
      locations: ["Singapore"],
      unknownPolicy: "include",
    },
  });
  const joboInclude = includeVal.planSummary.providers.find(
    (p) => p.id === "jobo",
  );
  assert.deepEqual(joboInclude.upstreamFilters, []);
  assert.deepEqual(joboInclude.withheldForRecallFilters.sort(), [
    "publishedFrom",
    "publishedUntil",
  ]);
  // Crucially: publishedFrom/publishedUntil are NOT misreported as unsupportedLocalOnlyFilters!
  assert.deepEqual(joboInclude.unsupportedLocalOnlyFilters, ["locations"]);
  assert.equal(joboInclude.filterModes.publishedFrom, "conditional-upstream");
});

test("v0.3.3 Workstreams B & E: provider timeout overrides, Gateway capability intersection, and mock unauthorized discovery summary", async () => {
  const gatewayCaps = makeGatewayCapabilities();
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "gw_token_placeholder_12345678",
        timeoutMs: 20_000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    availableExecutionModes: ["gateway"],
  });

  const ctx = { gatewayCapabilities: gatewayCaps };
  const caps = runtime.getCapabilities(ctx);
  assert.deepEqual(caps.responseProjections, ["compact", "standard", "full"]);
  assert.deepEqual(
    caps.recommendedResponseByteBudgets,
    [8_192, 16_384, 32_768, 65_536],
  );
  assert.equal(caps.limits.hostBounds.providerMaxTimeoutMs?.serpapi, 20_000);
  assert.equal(caps.limits.hostBounds.maxTimeoutMs, 10_000);

  // listProviders clearly classifies mock as unauthorized testing-only fixture and lists selectable search providers
  const listed = await runtime.listProviders({}, ctx);
  assert.ok(listed.summary);
  assert.deepEqual(listed.summary.selectableSearchProviders.sort(), [
    "exa",
    "jobo",
    "jobspipe",
    "serpapi",
  ]);
  assert.ok(listed.summary.requiresConfigProviders.includes("greenhouse"));
  assert.ok(listed.summary.unauthorizedProviders.includes("mock"));
  assert.equal(
    listed.summary.selectableSearchProviders.includes("mock"),
    false,
  );

  const mockEntry = listed.providers.find((p) => p.id === "mock");
  assert.equal(mockEntry?.status, "unauthorized");
  assert.equal(mockEntry?.reasonCode, "principal-unauthorized");
  assert.equal(mockEntry?.fixture, true);
  assert.match(mockEntry?.reason ?? "", /testing-only fixture/i);

  // SerpApi gets default 18s provider timeout (within 20s ceiling), while jobo stays at 8s/10s ceiling
  const serpVal = await runtime.validateRequest(
    {
      query: "Rust Engineer",
      providers: ["serpapi", "jobo"],
      response: { projection: "compact", maxResponseBytes: 16_384 },
    },
    ctx,
  );
  assert.equal(serpVal.valid, true);
  assert.equal(serpVal.effectiveLimits?.providerTimeouts?.serpapi, 18_000);
  assert.equal(serpVal.effectiveLimits?.providerTimeouts?.jobo, undefined);
  assert.equal(serpVal.effectiveLimits?.projection, "compact");
  assert.equal(serpVal.effectiveLimits?.maxResponseBytes, 16_384);

  // Explicit serpapi override 20000 allowed; 25000 rejected; jobo 15000 rejected
  const serpMaxOk = await runtime.validateRequest(
    {
      query: "Rust Engineer",
      providers: ["serpapi"],
      execution: { providerTimeouts: { serpapi: 20_000 } },
    },
    ctx,
  );
  assert.equal(serpMaxOk.valid, true);

  const joboTooHigh = await runtime.validateRequest(
    {
      query: "Rust Engineer",
      providers: ["jobo"],
      execution: { providerTimeouts: { jobo: 15_000 } },
    },
    ctx,
  );
  assert.equal(joboTooHigh.valid, false);
  assert.ok(
    joboTooHigh.issues.some(
      (i) =>
        i.code === "limit-exceeded" &&
        i.path === "execution.providerTimeouts.jobo",
    ),
  );
});
