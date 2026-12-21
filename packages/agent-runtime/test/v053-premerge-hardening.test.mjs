import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError, createAgentRuntime } from "../dist/index.js";

function makeGatewayCaps(overrides = {}) {
  return {
    apiVersion: "v1",
    contractVersion: "1.2.0",
    principalId: "hardening-principal",
    allowedProfiles: ["quick", "standard", "deep"],
    providers: [
      {
        id: "mock",
        category: "fixture",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: true,
        quotaUnits: { search: 1 },
      },
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
    },
    ...overrides,
  };
}

function makeMockExecuteResponse(
  requestId = "req-hardening-1",
  timeoutMs = 4_000,
) {
  return Response.json({
    requestId,
    provider: "mock",
    operation: "search",
    data: {
      opportunities: [],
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
    },
    metadata: {
      durationMs: 1,
      upstreamDurationMs: 1,
      timeoutMs,
      quotaUnits: 1,
    },
  });
}

function makeGatewayRuntime(fetchImpl, extra = {}) {
  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_hardening_token_0123456789abcdef",
        timeoutMs: 10_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
    ...extra,
  });
}

test("P1 repro: effective Gateway timeoutMs and maxPageSize propagate to /execute payload", async () => {
  const caps = makeGatewayCaps({
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 16_384,
      maxPageSize: 15,
      maxTimeoutMs: 4_000,
    },
  });
  const seenPayloads = [];
  const runtime = makeGatewayRuntime(
    async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/v1/capabilities") return Response.json(caps);
      seenPayloads.push(JSON.parse(String(init?.body)));
      return makeMockExecuteResponse("req-p1-timeout", 4_000);
    },
    { hostBounds: { maxTimeoutMs: 10_000, maxProviderPageSize: 50 } },
  );

  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.effectiveLimits?.timeoutMs, 4_000);

  await runtime.search({ query: "Frontend", profile: "quick" });
  assert.equal(seenPayloads.length, 1);
  assert.equal(seenPayloads[0]?.input?.timeoutMs, 4_000);
  assert.equal(seenPayloads[0]?.input?.limit, 15);
});

test("P1 bounds: Gateway ceiling higher than host default, host ceiling lower than Gateway, and explicit caller overrides", async () => {
  const highGwCaps = makeGatewayCaps({
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 12_000,
    },
  });
  let seen = [];
  const highGwRuntime = makeGatewayRuntime(
    async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(highGwCaps);
      seen.push(JSON.parse(String(init?.body)));
      return makeMockExecuteResponse("req-high-gw", 8_000);
    },
    { hostBounds: { maxTimeoutMs: 10_000 } },
  );

  // Gateway ceiling > host ceiling: Core default 8000 preserved
  const defaultVal = await highGwRuntime.validateRequest(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: highGwCaps },
  );
  assert.equal(defaultVal.valid, true);
  assert.equal(defaultVal.effectiveLimits?.timeoutMs, 8_000);
  await highGwRuntime.search(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: highGwCaps },
  );
  assert.equal(seen[0]?.input?.timeoutMs, 8_000);

  // Explicit 9000 below host ceiling 10000 and Gateway 12000 succeeds
  await highGwRuntime.search(
    { query: "Frontend", profile: "quick", execution: { timeoutMs: 9_000 } },
    { gatewayCapabilities: highGwCaps },
  );
  assert.equal(seen[1]?.input?.timeoutMs, 9_000);

  // Explicit 11000 above host ceiling 10000 rejected with 0 execute calls
  const countBefore = seen.length;
  await assert.rejects(
    () =>
      highGwRuntime.search(
        {
          query: "Frontend",
          profile: "quick",
          execution: { timeoutMs: 11_000 },
        },
        { gatewayCapabilities: highGwCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(seen.length, countBefore);

  // Host ceiling (3000) lower than Gateway ceiling (6000)
  const midGwCaps = makeGatewayCaps({
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 6_000,
    },
  });
  seen = [];
  const lowHostRuntime = makeGatewayRuntime(
    async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(midGwCaps);
      seen.push(JSON.parse(String(init?.body)));
      return makeMockExecuteResponse("req-low-host", 3_000);
    },
    { hostBounds: { maxTimeoutMs: 3_000 } },
  );
  const lowVal = await lowHostRuntime.validateRequest(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: midGwCaps },
  );
  assert.equal(lowVal.effectiveLimits?.timeoutMs, 3_000);
  await lowHostRuntime.search(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: midGwCaps },
  );
  assert.equal(seen[0]?.input?.timeoutMs, 3_000);

  // Explicit caller timeout below both ceilings (2500)
  await lowHostRuntime.search(
    { query: "Frontend", profile: "quick", execution: { timeoutMs: 2_500 } },
    { gatewayCapabilities: midGwCaps },
  );
  assert.equal(seen[1]?.input?.timeoutMs, 2_500);

  // Explicit caller timeout above host ceiling (4000) rejected
  await assert.rejects(
    () =>
      lowHostRuntime.search(
        {
          query: "Frontend",
          profile: "quick",
          execution: { timeoutMs: 4_000 },
        },
        { gatewayCapabilities: midGwCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(seen.length, 2);
});

test("P1 bounds: explicit timeout above Gateway ceiling rejected; authorized provider timeouts and SerpApi default preserved", async () => {
  const providerCaps = makeGatewayCaps({
    providers: [
      {
        id: "mock",
        category: "fixture",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: true,
        quotaUnits: { search: 1 },
      },
      {
        id: "exa",
        category: "web-search",
        operations: ["search"],
        capabilities: { pagination: false, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { search: 1 },
      },
      {
        id: "serpapi",
        category: "job-search",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { search: 1 },
      },
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 4_000,
      providerMaxTimeoutMs: {
        exa: 9_000,
        serpapi: 20_000,
      },
    },
  });
  const seen = new Map();
  const runtime = makeGatewayRuntime(
    async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(providerCaps);
      const match = /^\/v1\/providers\/([^/]+)\/execute$/.exec(p);
      const id = match?.[1] ?? "unknown";
      seen.set(id, JSON.parse(String(init?.body)));
      return Response.json({
        requestId: `req-${id}`,
        provider: id,
        operation: "search",
        data: {
          opportunities: [],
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
        },
        metadata: {
          durationMs: 1,
          upstreamDurationMs: 1,
          timeoutMs: 4_000,
          quotaUnits: 1,
        },
      });
    },
    {
      hostBounds: {
        maxTimeoutMs: 10_000,
        maxProviderTimeoutMs: 25_000,
        providerMaxTimeouts: { exa: 9_000, serpapi: 20_000 },
      },
    },
  );

  // Explicit timeoutMs above Gateway ceiling rejected with 0 execute calls
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Frontend",
          providers: ["mock"],
          execution: { timeoutMs: 5_000 },
        },
        { gatewayCapabilities: providerCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(seen.size, 0);

  // Authorized exa provider timeout (7500 > Gateway default 4000) and SerpApi default (18000) preserved; mock stays 4000
  const val = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["mock", "exa", "serpapi"],
      execution: { providerTimeouts: { exa: 7_500 } },
    },
    { gatewayCapabilities: providerCaps },
  );
  assert.equal(val.valid, true);
  assert.equal(val.effectiveLimits?.timeoutMs, 4_000);
  assert.equal(val.effectiveLimits?.providerTimeouts?.exa, 7_500);
  assert.equal(val.effectiveLimits?.providerTimeouts?.serpapi, 18_000);

  const searchRes = await runtime.search(
    {
      query: "Frontend",
      providers: ["mock", "exa", "serpapi"],
      execution: { providerTimeouts: { exa: 7_500 } },
    },
    { gatewayCapabilities: providerCaps },
  );
  assert.equal(seen.get("mock")?.input?.timeoutMs, 4_000);
  assert.equal(seen.get("exa")?.input?.timeoutMs, 7_500);
  assert.equal(seen.get("serpapi")?.input?.timeoutMs, 18_000);
  assert.equal(
    searchRes.metadata.providers.find((p) => p.provider === "exa")?.timeoutMs,
    7_500,
  );
  assert.equal(
    searchRes.metadata.providers.find((p) => p.provider === "serpapi")
      ?.timeoutMs,
    18_000,
  );

  // Explicit non-profile search without preloaded caps uses host defaults (no discovery call)
  let capCalls = 0;
  const noCapRuntime = makeGatewayRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      capCalls++;
      return Response.json(providerCaps);
    }
    seen.set("explicit-mock", JSON.parse(String(init?.body)));
    return makeMockExecuteResponse("req-explicit", 8_000);
  });
  await noCapRuntime.search({ query: "Frontend", providers: ["mock"] });
  assert.equal(capCalls, 0);
  assert.equal(seen.get("explicit-mock")?.input?.timeoutMs, 8_000);

  // Remaining deadline shorter than selected timeout clamps payload timeoutMs
  const nowMs = 1_765_000_000_000;
  let deadlinePayload;
  const dlRuntime = makeGatewayRuntime(
    async (_url, init) => {
      deadlinePayload = JSON.parse(String(init?.body));
      return makeMockExecuteResponse("req-dl", 1_000);
    },
    {
      clock: {
        now: () => nowMs,
        monotonic: () => nowMs,
        schedule: () => () => {},
      },
      gatewayDeps: {
        now: () => nowMs,
        fetch: async (_url, init) => {
          deadlinePayload = JSON.parse(String(init?.body));
          return makeMockExecuteResponse("req-dl", 1_000);
        },
      },
    },
  );
  await dlRuntime.search(
    { query: "Frontend", providers: ["mock"] },
    { gatewayCapabilities: providerCaps, deadlineAtMs: nowMs + 1_200 },
  );
  assert.ok(deadlinePayload.input.timeoutMs <= 1_200);

  // When Gateway omits providerMaxTimeoutMs.serpapi and caps maxTimeoutMs at 4000, SerpApi clamps to 4000
  const noSerpOverrideCaps = makeGatewayCaps({
    providers: providerCaps.providers,
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 4_000,
    },
  });
  let serpClampedPayload;
  const serpClampRuntime = makeGatewayRuntime(async (_url, init) => {
    serpClampedPayload = JSON.parse(String(init?.body));
    return Response.json({
      requestId: "req-serp-clamped",
      provider: "serpapi",
      operation: "search",
      data: {
        opportunities: [],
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
      },
      metadata: {
        durationMs: 1,
        upstreamDurationMs: 1,
        timeoutMs: 4_000,
        quotaUnits: 1,
      },
    });
  });
  const serpVal = await serpClampRuntime.validateRequest(
    { query: "Frontend", providers: ["serpapi"] },
    { gatewayCapabilities: noSerpOverrideCaps },
  );
  assert.equal(serpVal.effectiveLimits?.timeoutMs, 4_000);
  assert.equal(serpVal.effectiveLimits?.providerTimeouts?.serpapi, undefined);
  await serpClampRuntime.search(
    { query: "Frontend", providers: ["serpapi"] },
    { gatewayCapabilities: noSerpOverrideCaps },
  );
  assert.equal(serpClampedPayload.input.timeoutMs, 4_000);
});

test("P1 bounds: Direct and Fixture modes remain compatible with effective policy planning", async () => {
  const fixtureRuntime = createAgentRuntime({
    executionConfig: { mode: "fixture" },
  });
  const fixtureRes = await fixtureRuntime.search({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(fixtureRes.metadata.status, "complete");

  const directRuntime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const directVal = await directRuntime.validateRequest({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(directVal.valid, true);
  assert.equal(directVal.effectiveLimits?.timeoutMs, 8_000);
  const directRes = await directRuntime.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(directRes.metadata.status, "complete");
});

test("P1 repro: incompatible Gateway contract aborts search before dispatch (preloaded and discovered)", async () => {
  const incompatibleCaps = makeGatewayCaps({ contractVersion: "2.0.0" });
  let executeCalls = 0;
  const runtime = makeGatewayRuntime(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities") return Response.json(incompatibleCaps);
    executeCalls++;
    return makeMockExecuteResponse("req-p1-fatal");
  });

  // Preloaded incompatible contract (explicit non-profile search)
  const validation = await runtime.validateRequest(
    { query: "Frontend", providers: ["mock"] },
    { gatewayCapabilities: incompatibleCaps },
  );
  assert.equal(validation.valid, false);
  assert.ok(validation.issues.some((i) => i.code === "protocol-incompatible"));

  await assert.rejects(
    () =>
      runtime.search(
        { query: "Frontend", providers: ["mock"] },
        { gatewayCapabilities: incompatibleCaps },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "PROTOCOL_INCOMPATIBLE" &&
      err.status === 409,
  );
  assert.equal(executeCalls, 0);

  // Discovered incompatible contract (profile search)
  await assert.rejects(
    () => runtime.search({ query: "Frontend", profile: "quick" }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "PROTOCOL_INCOMPATIBLE" &&
      err.status === 409,
  );
  assert.equal(executeCalls, 0);
});

test("P2 repro: exhausted lifecycle deadline under injected clock prevents Core execution", async () => {
  let clockNow = 0;
  let executeCalls = 0;
  const caps = makeGatewayCaps();
  const runtime = makeGatewayRuntime(
    async (url) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/v1/capabilities") {
        clockNow += 750;
        return Response.json(caps);
      }
      executeCalls++;
      return makeMockExecuteResponse("req-p2-deadline");
    },
    {
      clock: {
        now: () => clockNow,
        monotonic: () => clockNow,
        schedule: () => () => {},
      },
      gatewayDeps: {
        now: () => clockNow,
        fetch: async (url) => {
          const pathname = new URL(String(url)).pathname;
          if (pathname === "/v1/capabilities") {
            clockNow += 750;
            return Response.json(caps);
          }
          executeCalls++;
          return makeMockExecuteResponse("req-p2-deadline");
        },
      },
    },
  );

  await assert.rejects(
    () =>
      runtime.search({
        query: "Frontend",
        profile: "quick",
        execution: { deadlineMs: 500 },
      }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(executeCalls, 0);
});
