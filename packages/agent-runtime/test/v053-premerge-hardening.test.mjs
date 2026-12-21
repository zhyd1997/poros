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
