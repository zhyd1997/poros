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

  // Discovered incompatible contract lacking allowedProfiles also reports PROTOCOL_INCOMPATIBLE (not AUTHORIZATION_FAILED)
  const noProfilesIncompat = makeGatewayCaps({
    contractVersion: "2.0.0",
    allowedProfiles: undefined,
  });
  const noProfRuntime = makeGatewayRuntime(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities")
      return Response.json(noProfilesIncompat);
    executeCalls++;
    return makeMockExecuteResponse("req-p1-fatal-noprof");
  });
  const noProfVal = await noProfRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(noProfVal.valid, false);
  assert.equal(noProfVal.validationScope.gateway, true);
  assert.equal(noProfVal.issues[0]?.code, "protocol-incompatible");
  assert.equal(noProfVal.gatewayCompatibility?.compatible, false);
  await assert.rejects(
    () => noProfRuntime.search({ query: "Frontend", profile: "quick" }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "PROTOCOL_INCOMPATIBLE" &&
      err.status === 409,
  );
  assert.equal(executeCalls, 0);
});

test("P1 fatal issues: contract versions (1.2.0, 1.3.0, missing baseline), profile authz matrix, explicit partial failures, invalid options/plans, and non-fatal warnings", async () => {
  // Compatible 1.2.0, additive minor 1.3.0, and missing contractVersion (baseline 1.0.0)
  for (const contractVersion of ["1.2.0", "1.3.0", undefined]) {
    const caps = makeGatewayCaps(
      contractVersion === undefined ? {} : { contractVersion },
    );
    if (contractVersion === undefined) delete caps.contractVersion;
    let execs = 0;
    const rt = makeGatewayRuntime(async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(caps);
      execs++;
      return makeMockExecuteResponse("req-compat-ok");
    });
    const res = await rt.search(
      { query: "Frontend", profile: "quick" },
      { gatewayCapabilities: caps },
    );
    assert.equal(res.metadata.status, "complete");
    assert.equal(execs, 1);
  }

  // Authorized profile, unauthorized explicit profile provider, disabled explicit profile provider, mixed selection
  const matrixCaps = makeGatewayCaps({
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
        id: "jobo",
        category: "job-search",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: false,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { search: 1 },
        unavailableReason: "Disabled in test Gateway.",
      },
    ],
  });
  let matrixExecs = 0;
  let matrixCapCalls = 0;
  const matrixRuntime = makeGatewayRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      matrixCapCalls++;
      return Response.json(matrixCaps);
    }
    matrixExecs++;
    if (p === "/v1/providers/exa/execute") {
      return Response.json(
        {
          requestId: "req-exa-unauth",
          error: {
            code: "AUTHORIZATION_FAILED",
            message: "exa unauthorized",
            retryable: false,
            source: "gateway",
            provider: "exa",
            usage: { upstreamDispatched: false, requests: 0 },
          },
        },
        { status: 403 },
      );
    }
    return makeMockExecuteResponse("req-matrix-mock");
  });

  // Authorized profile search
  const authProfile = await matrixRuntime.search(
    { query: "Frontend", profile: "quick", providers: ["mock"] },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(authProfile.metadata.status, "complete");
  assert.equal(matrixExecs, 1);

  // Unauthorized explicit profile provider -> 0 execute calls
  matrixExecs = 0;
  await assert.rejects(
    () =>
      matrixRuntime.search(
        { query: "Frontend", profile: "quick", providers: ["exa"] },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Disabled explicit profile provider -> 0 execute calls
  await assert.rejects(
    () =>
      matrixRuntime.search(
        { query: "Frontend", profile: "quick", providers: ["jobo"] },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Mixed authorized + unauthorized profile selection -> 0 execute calls
  await assert.rejects(
    () =>
      matrixRuntime.search(
        { query: "Frontend", profile: "standard", providers: ["mock", "exa"] },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Explicit non-profile search preserves partial provider failure semantics (no unconditional /v1/capabilities)
  matrixCapCalls = 0;
  const partialRes = await matrixRuntime.search(
    { query: "Frontend", providers: ["mock", "exa"] },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(partialRes.metadata.status, "partial");
  assert.equal(matrixCapCalls, 0);
  assert.equal(matrixExecs, 2);

  // Invalid provider options abort before dispatch with INVALID_INPUT
  matrixExecs = 0;
  await assert.rejects(
    () =>
      matrixRuntime.search(
        {
          query: "Frontend",
          providers: ["greenhouse"],
        },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Invalid execution plan (e.g., exa scopeStrategy="per-scope" with empty scopes) rejected with INVALID_INPUT before dispatch
  const planRuntime = makeGatewayRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") return Response.json(matrixCaps);
    matrixExecs++;
    return makeMockExecuteResponse("req-plan");
  });
  await assert.rejects(
    () =>
      planRuntime.search({
        query: "Frontend",
        providers: ["exa"],
        providerOptions: {
          exa: { scopeStrategy: "per-scope", scopes: [] },
        },
      }),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Non-fatal budget warnings (timeoutMs > deadlineMs / scope-budget-shortfall) still allow execution
  const warningVal = await matrixRuntime.validateRequest(
    {
      query: "Frontend",
      providers: ["mock"],
      execution: { timeoutMs: 2_000, deadlineMs: 1_000 },
    },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(warningVal.valid, true);
  assert.ok(warningVal.issues.some((i) => i.code === "budget-conflict"));
  const warningSearch = await matrixRuntime.search(
    {
      query: "Frontend",
      providers: ["mock"],
      execution: { timeoutMs: 2_000, deadlineMs: 1_000 },
    },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(warningSearch.metadata.status, "complete");
  assert.equal(matrixExecs, 1);
});

test("P2 repro: exhausted lifecycle deadline under injected clock prevents Core execution", async () => {
  let clockNow = 0;
  let executeCalls = 0;
  const caps = makeGatewayCaps();
  const runtime = makeGatewayRuntime(null, {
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
  });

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

test("P2 deadlines: zero remaining, positive remaining (500-300=200), host vs requested deadline, and discovery cancellation", async () => {
  const caps = makeGatewayCaps();
  let clockNow = 1000;
  let execCalls = 0;
  let seenTimeoutMs;

  const makeClockRuntime = (fetchFn) =>
    makeGatewayRuntime(null, {
      clock: {
        now: () => clockNow,
        monotonic: () => clockNow,
        schedule: () => () => {},
      },
      gatewayDeps: { now: () => clockNow, fetch: fetchFn },
    });

  // Exactly 0ms remaining (deadlineAtMs === nowMs) -> REQUEST_TIMEOUT (504), 0 calls
  const zeroRuntime = makeClockRuntime(async () => {
    execCalls++;
    return Response.json(caps);
  });
  await assert.rejects(
    () =>
      zeroRuntime.search(
        { query: "Frontend", profile: "quick" },
        { deadlineAtMs: clockNow },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(execCalls, 0);

  // Discovery consumes 300ms of a 500ms requested deadline -> Core receives at most 200ms
  clockNow = 0;
  const remainingRuntime = makeClockRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow += 300;
      return Response.json(caps);
    }
    execCalls++;
    seenTimeoutMs = JSON.parse(String(init?.body))?.input?.timeoutMs;
    return makeMockExecuteResponse("req-rem-200", 200);
  });
  const remRes = await remainingRuntime.search({
    query: "Frontend",
    profile: "quick",
    execution: { deadlineMs: 500 },
  });
  assert.equal(remRes.metadata.status, "complete");
  assert.equal(execCalls, 1);
  assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= 200);

  // Requested deadline (400ms) shorter than host deadlineAtMs (+5000ms)
  clockNow = 0;
  const reqShorterRuntime = makeClockRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow += 250;
      return Response.json(caps);
    }
    seenTimeoutMs = JSON.parse(String(init?.body))?.input?.timeoutMs;
    return makeMockExecuteResponse("req-shorter", 150);
  });
  await reqShorterRuntime.search(
    { query: "Frontend", profile: "quick", execution: { deadlineMs: 400 } },
    { deadlineAtMs: 5_000 },
  );
  assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= 150);

  // Host deadlineAtMs (+250ms) shorter than requested deadline (5000ms)
  clockNow = 0;
  const hostShorterRuntime = makeClockRuntime(async (url, init) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow += 100;
      return Response.json(caps);
    }
    seenTimeoutMs = JSON.parse(String(init?.body))?.input?.timeoutMs;
    return makeMockExecuteResponse("req-host-shorter", 135);
  });
  await hostShorterRuntime.search(
    { query: "Frontend", profile: "quick", execution: { deadlineMs: 5_000 } },
    { deadlineAtMs: 250 },
  );
  assert.ok(seenTimeoutMs !== undefined && seenTimeoutMs <= 135);

  // Deadline exceeded during planning (after discovery returned cleanly, before executeSearchPlan)
  clockNow = 0;
  execCalls = 0;
  const planningTimeoutRuntime = makeClockRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      clockNow = 500;
      return Response.json(caps);
    }
    execCalls++;
    return makeMockExecuteResponse("req-plan-to");
  });
  await assert.rejects(
    () =>
      planningTimeoutRuntime.search({
        query: "Frontend",
        profile: "quick",
        execution: { deadlineMs: 500 },
      }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(execCalls, 0);

  // Pre-aborted caller signal in validateRequest & listProviders -> REQUEST_CANCELLED (408) with 0 calls
  const preAbort = new AbortController();
  preAbort.abort(new DOMException("Cancelled", "AbortError"));
  let abortCalls = 0;
  const abortRuntime = makeClockRuntime(async () => {
    abortCalls++;
    return Response.json(caps);
  });
  await assert.rejects(
    () =>
      abortRuntime.validateRequest(
        { query: "Frontend", profile: "quick" },
        { signal: preAbort.signal },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
  await assert.rejects(
    () => abortRuntime.listProviders({}, { signal: preAbort.signal }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
  assert.equal(abortCalls, 0);

  // Caller cancellation during discovery -> REQUEST_CANCELLED (408), 0 execute calls
  const midAbort = new AbortController();
  let midExecs = 0;
  const midAbortRuntime = makeClockRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      midAbort.abort(new DOMException("User aborted", "AbortError"));
      return Response.json(caps);
    }
    midExecs++;
    return makeMockExecuteResponse("req-never");
  });
  await assert.rejects(
    () =>
      midAbortRuntime.search(
        { query: "Frontend", profile: "quick" },
        { signal: midAbort.signal },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
  assert.equal(midExecs, 0);
});

test("P2 deadlines: expiration during active multi-page execution preserves page 1 as partial deadline result", async () => {
  let clockNow = 0;
  let pages = 0;
  const caps = makeGatewayCaps();
  const runtime = makeGatewayRuntime(null, {
    clock: {
      now: () => clockNow,
      monotonic: () => clockNow,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => clockNow,
      fetch: async () => {
        pages++;
        clockNow = 350;
        return Response.json({
          requestId: "req-page-1",
          provider: "mock",
          operation: "search",
          data: {
            opportunities: [
              {
                title: "Frontend Engineer",
                company: "Acme",
                excerpt: "React role",
                locations: ["Remote"],
                remoteEligible: true,
                employmentTypes: ["full-time"],
                salary: null,
                requiredSkills: ["TypeScript"],
                publishedAt: "2026-12-01T00:00:00.000Z",
                applicationUrl: "https://example.invalid/jobs/p1",
                visaSponsorship: null,
                timezones: null,
                seniority: "senior",
                language: "en",
                sources: [
                  {
                    provider: "mock",
                    postingId: "p1",
                    url: "https://example.invalid/jobs/p1",
                    retrievedAt: "2026-12-10T00:00:00.000Z",
                    evidence: [],
                  },
                ],
              },
            ],
            nextCursor: "page-2",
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
            timeoutMs: 300,
            quotaUnits: 1,
          },
        });
      },
    },
  });

  const result = await runtime.search(
    {
      query: "Frontend",
      providers: ["mock"],
      execution: { deadlineMs: 300, requestBudget: 3 },
    },
    { gatewayCapabilities: caps },
  );
  assert.equal(pages, 1);
  assert.equal(result.metadata.status, "partial");
  assert.equal(result.metadata.providers[0]?.stopReason, "deadline");
  assert.equal(result.opportunities.length, 1);
});

function makeSearchProviderCap(id, category = "job-search") {
  return {
    id,
    category,
    operations: ["search"],
    capabilities: { pagination: id !== "exa", filters: [] },
    available: true,
    requiresConfig: false,
    fixture: id === "mock",
    quotaUnits: { search: 1 },
  };
}

function makeTimeoutGatewayCaps(limits = {}) {
  return makeGatewayCaps({
    providers: [
      makeSearchProviderCap("mock", "fixture"),
      makeSearchProviderCap("exa", "web-search"),
      makeSearchProviderCap("serpapi", "web-search"),
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
      ...limits,
    },
  });
}

function makeProviderExecuteResponse(provider, timeoutMs) {
  return Response.json({
    requestId: `req-${provider}`,
    provider,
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

function makeTimeoutRuntime(caps, extra = {}) {
  const seen = new Map();
  const executeCalls = { count: 0 };
  const runtime = makeGatewayRuntime(async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities") return Response.json(caps);
    const match = /^\/v1\/providers\/([^/]+)\/execute$/.exec(pathname);
    const provider = match?.[1] ?? "unknown";
    const payload = JSON.parse(String(init?.body));
    executeCalls.count++;
    seen.set(provider, payload);
    return makeProviderExecuteResponse(
      provider,
      payload?.input?.timeoutMs ?? 8_000,
    );
  }, extra);
  return { runtime, seen, executeCalls };
}

test("P1 provider ceilings: lower Exa ceiling clamps default and explicit global timeouts", async () => {
  const caps = makeTimeoutGatewayCaps({
    providerMaxTimeoutMs: { exa: 2_000, serpapi: 20_000 },
  });
  const { runtime, seen, executeCalls } = makeTimeoutRuntime(caps);
  const ctx = { gatewayCapabilities: caps };

  const defaultVal = await runtime.validateRequest(
    { query: "Frontend", providers: ["exa"] },
    ctx,
  );
  assert.equal(defaultVal.valid, true);
  assert.equal(defaultVal.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(defaultVal.effectiveLimits?.providerTimeouts?.exa, 2_000);
  await runtime.search({ query: "Frontend", providers: ["exa"] }, ctx);
  assert.equal(seen.get("exa")?.input?.timeoutMs, 2_000);

  const explicitHighVal = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 6_000 },
    },
    ctx,
  );
  assert.equal(explicitHighVal.valid, true);
  assert.equal(explicitHighVal.effectiveLimits?.timeoutMs, 6_000);
  assert.equal(explicitHighVal.effectiveLimits?.providerTimeouts?.exa, 2_000);
  await runtime.search(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 6_000 },
    },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 2_000);

  const explicitLowVal = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 1_000 },
    },
    ctx,
  );
  assert.equal(explicitLowVal.valid, true);
  assert.equal(explicitLowVal.effectiveLimits?.timeoutMs, 1_000);
  assert.equal(
    explicitLowVal.effectiveLimits?.providerTimeouts?.exa,
    undefined,
  );
  await runtime.search(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 1_000 },
    },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 1_000);

  const explicitProviderVal = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { providerTimeouts: { exa: 1_500 } },
    },
    ctx,
  );
  assert.equal(explicitProviderVal.valid, true);
  assert.equal(
    explicitProviderVal.effectiveLimits?.providerTimeouts?.exa,
    1_500,
  );
  await runtime.search(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { providerTimeouts: { exa: 1_500 } },
    },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 1_500);

  const beforeReject = executeCalls.count;
  const tooHigh = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { providerTimeouts: { exa: 2_500 } },
    },
    ctx,
  );
  assert.equal(tooHigh.valid, false);
  assert.ok(
    tooHigh.issues.some(
      (issue) =>
        issue.code === "limit-exceeded" &&
        issue.path === "execution.providerTimeouts.exa",
    ),
  );
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Frontend",
          providers: ["exa"],
          execution: { providerTimeouts: { exa: 2_500 } },
        },
        ctx,
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(executeCalls.count, beforeReject);
});

test("P1 provider ceilings: global ceilings, SerpApi defaults, and remaining deadlines stay consistent", async () => {
  const unrestrictedCaps = makeTimeoutGatewayCaps();
  const { runtime: unrestrictedRuntime, seen: unrestrictedSeen } =
    makeTimeoutRuntime(unrestrictedCaps);
  const unrestrictedVal = await unrestrictedRuntime.validateRequest(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: unrestrictedCaps },
  );
  assert.equal(unrestrictedVal.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(
    unrestrictedVal.effectiveLimits?.providerTimeouts?.exa,
    undefined,
  );
  await unrestrictedRuntime.search(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: unrestrictedCaps },
  );
  assert.equal(unrestrictedSeen.get("exa")?.input?.timeoutMs, 8_000);

  const globalCapCaps = makeTimeoutGatewayCaps({ maxTimeoutMs: 4_000 });
  const { runtime: globalCapRuntime, seen: globalCapSeen } =
    makeTimeoutRuntime(globalCapCaps);
  const globalCapVal = await globalCapRuntime.validateRequest(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: globalCapCaps },
  );
  assert.equal(globalCapVal.effectiveLimits?.timeoutMs, 4_000);
  await globalCapRuntime.search(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: globalCapCaps },
  );
  assert.equal(globalCapSeen.get("exa")?.input?.timeoutMs, 4_000);

  const serpCaps = makeTimeoutGatewayCaps({
    providerMaxTimeoutMs: { serpapi: 20_000 },
  });
  const { runtime: serpRuntime, seen: serpSeen } = makeTimeoutRuntime(serpCaps);
  const serpDefaultVal = await serpRuntime.validateRequest(
    { query: "Frontend", providers: ["serpapi"] },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpDefaultVal.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(
    serpDefaultVal.effectiveLimits?.providerTimeouts?.serpapi,
    18_000,
  );
  await serpRuntime.search(
    { query: "Frontend", providers: ["serpapi"] },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpSeen.get("serpapi")?.input?.timeoutMs, 18_000);

  const serpExplicitVal = await serpRuntime.validateRequest(
    {
      query: "Frontend",
      providers: ["serpapi"],
      execution: { timeoutMs: 6_000 },
    },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpExplicitVal.effectiveLimits?.timeoutMs, 6_000);
  assert.equal(
    serpExplicitVal.effectiveLimits?.providerTimeouts?.serpapi,
    undefined,
  );
  await serpRuntime.search(
    {
      query: "Frontend",
      providers: ["serpapi"],
      execution: { timeoutMs: 6_000 },
    },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpSeen.get("serpapi")?.input?.timeoutMs, 6_000);

  const nowMs = 1_765_000_000_000;
  const deadlineCaps = makeTimeoutGatewayCaps({
    providerMaxTimeoutMs: { exa: 2_000 },
  });
  let deadlinePayload;
  const deadlineRuntime = makeGatewayRuntime(null, {
    clock: {
      now: () => nowMs,
      monotonic: () => nowMs,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => nowMs,
      fetch: async (_url, init) => {
        deadlinePayload = JSON.parse(String(init?.body));
        return makeProviderExecuteResponse(
          "exa",
          deadlinePayload?.input?.timeoutMs ?? 500,
        );
      },
    },
  });
  await deadlineRuntime.search(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: deadlineCaps, deadlineAtMs: nowMs + 500 },
  );
  assert.ok(
    deadlinePayload?.input?.timeoutMs !== undefined &&
      deadlinePayload.input.timeoutMs <= 500,
  );

  let exhaustedCalls = 0;
  const exhaustedRuntime = makeGatewayRuntime(null, {
    clock: {
      now: () => nowMs,
      monotonic: () => nowMs,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => nowMs,
      fetch: async () => {
        exhaustedCalls++;
        return makeProviderExecuteResponse("exa", 2_000);
      },
    },
  });
  await assert.rejects(
    () =>
      exhaustedRuntime.search(
        { query: "Frontend", providers: ["exa"] },
        { gatewayCapabilities: deadlineCaps, deadlineAtMs: nowMs },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(exhaustedCalls, 0);
});

test("P1 provider ceilings: mixed Exa and SerpApi timeouts stay independent", async () => {
  const caps = makeTimeoutGatewayCaps({
    maxTimeoutMs: 10_000,
    providerMaxTimeoutMs: { exa: 2_000, serpapi: 20_000 },
  });
  const { runtime, seen } = makeTimeoutRuntime(caps);
  const ctx = { gatewayCapabilities: caps };

  const validation = await runtime.validateRequest(
    { query: "Frontend", providers: ["exa", "serpapi"] },
    ctx,
  );
  assert.equal(validation.valid, true);
  assert.equal(validation.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(validation.effectiveLimits?.providerTimeouts?.exa, 2_000);
  assert.equal(validation.effectiveLimits?.providerTimeouts?.serpapi, 18_000);

  const result = await runtime.search(
    { query: "Frontend", providers: ["exa", "serpapi"] },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 2_000);
  assert.equal(seen.get("serpapi")?.input?.timeoutMs, 18_000);
  assert.equal(
    result.metadata.providers.find((provider) => provider.provider === "exa")
      ?.timeoutMs,
    2_000,
  );
  assert.equal(
    result.metadata.providers.find(
      (provider) => provider.provider === "serpapi",
    )?.timeoutMs,
    18_000,
  );
});
