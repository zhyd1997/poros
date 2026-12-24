import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "../dist/index.js";
import {
  makeGreenhouseGatewayCaps,
  makeGatewayRuntime,
  makeMockExecuteResponse,
} from "./v053-runtime-regressions-helpers.mjs";

test("eligibility: empty eligible set fails, disabled/unauthorized skipped, and mixed explicit selection preserves structured diagnostics", async () => {
  const caps = {
    ...makeGreenhouseGatewayCaps(),
    providers: [
      {
        id: "greenhouse",
        category: "ats",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: true,
        fixture: false,
        quotaUnits: { search: 1 },
      },
      {
        id: "exa",
        category: "web-search",
        operations: ["search"],
        capabilities: { pagination: false, filters: [] },
        available: false,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { search: 1 },
      },
    ],
  };

  const gwRuntime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_elig_empty_token_0123456789",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
  });

  // Empty eligible set: greenhouse needs boards, exa disabled
  const empty = await gwRuntime.validateRequest(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: caps },
  );
  assert.equal(empty.valid, false);
  assert.equal(empty.issues[0]?.code, "invalid_input");

  // Mixed explicit selection retains unconfigured greenhouse so structured invalid-provider-options diagnostic is emitted
  const directRuntime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const mixed = await directRuntime.validateRequest({
    query: "Frontend",
    profile: "standard",
    providers: ["mock", "greenhouse"],
  });
  assert.equal(mixed.valid, false);
  assert.ok(
    mixed.issues.some(
      (i) =>
        i.provider === "greenhouse" && i.code === "invalid-provider-options",
    ),
  );

  // Explicit request violating option ceiling preserves limit-exceeded diagnostic
  const tooManyBoards = await directRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
    providers: ["greenhouse"],
    providerOptions: {
      greenhouse: {
        boards: Array.from({ length: 25 }, (_, i) => `board-${i}`),
      },
    },
  });
  assert.equal(tooManyBoards.valid, false);
  assert.ok(
    tooManyBoards.issues.some(
      (i) => i.provider === "greenhouse" && i.code === "limit-exceeded",
    ),
  );
});

test("eligibility: caller options exceeding Gateway maxPageSize skip auto-selection", async () => {
  const caps = {
    ...makeGreenhouseGatewayCaps(),
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 20,
      maxTimeoutMs: 10_000,
    },
  };
  const gwRuntime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_elig_ceil_token_0123456789",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
  });

  // mock has pageSize=30 > Gateway maxPageSize=20 -> skipped; greenhouse valid -> selected
  const res = await gwRuntime.validateRequest(
    {
      query: "Frontend",
      profile: "quick",
      providerOptions: {
        mock: { pageSize: 30 },
        greenhouse: { boards: ["stripe"] },
      },
    },
    { gatewayCapabilities: caps },
  );
  assert.equal(res.valid, true);
  assert.deepEqual(
    res.planSummary?.providers.map((p) => p.id),
    ["greenhouse"],
  );
});

test("operation context: preloaded capabilities send 0 requests; profile search sends 1; explicit search sends 0", async () => {
  let capCalls = 0;
  let execCalls = 0;
  const mockOnlyCaps = {
    ...makeGreenhouseGatewayCaps(),
    providers: makeGreenhouseGatewayCaps().providers.filter(
      (p) => p.id === "mock",
    ),
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 25,
      maxTimeoutMs: 4_000,
    },
  };
  const runtime = makeGatewayRuntime(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities") {
      capCalls++;
      return Response.json(mockOnlyCaps);
    }
    execCalls++;
    return makeMockExecuteResponse();
  });

  // Preloaded capabilities -> 0 HTTP requests
  const preloaded = await runtime.validateRequest(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: mockOnlyCaps },
  );
  assert.equal(preloaded.valid, true);
  assert.equal(capCalls, 0);
  assert.equal(execCalls, 0);

  // Profile search without preloaded caps -> exactly 1 capabilities call + 1 execute call
  const profileSearch = await runtime.search({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(profileSearch.metadata.status, "complete");
  assert.equal(capCalls, 1);
  assert.equal(execCalls, 1);

  // Profile search requesting pageSize above discovered Gateway maxPageSize fails with LIMIT_EXCEEDED
  capCalls = 0;
  execCalls = 0;
  await assert.rejects(
    () =>
      runtime.search({
        query: "Frontend",
        profile: "quick",
        execution: { providerPageSize: 30 },
      }),
    (error) => error.code === "LIMIT_EXCEEDED",
  );
  assert.equal(capCalls, 1);
  assert.equal(execCalls, 0);

  // Explicit non-profile search without preloaded caps -> 0 capabilities calls + 1 execute call
  capCalls = 0;
  execCalls = 0;
  const explicitSearch = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(explicitSearch.metadata.status, "complete");
  assert.equal(capCalls, 0);
  assert.equal(execCalls, 1);
});

test("operation context: handles rejected, cancelled, and timed-out discovery cleanly", async () => {
  // 401 rejection during validation -> reported as error issue with 1 HTTP call
  let capCalls = 0;
  const unauthRuntime = makeGatewayRuntime(async () => {
    capCalls++;
    return new Response(
      JSON.stringify({
        error: { code: "AUTHENTICATION_FAILED", message: "bad token" },
      }),
      { status: 401, headers: { "content-type": "application/json" } },
    );
  });
  const val401 = await unauthRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(val401.valid, false);
  assert.equal(capCalls, 1);
  assert.equal(val401.issues[0]?.code, "authentication_failed");

  // 503 rejection during search -> throws GATEWAY_UNAVAILABLE
  capCalls = 0;
  const downRuntime = makeGatewayRuntime(async () => {
    capCalls++;
    return new Response(
      JSON.stringify({
        error: { code: "UPSTREAM_UNAVAILABLE", message: "down" },
      }),
      { status: 503, headers: { "content-type": "application/json" } },
    );
  });
  await assert.rejects(
    () => downRuntime.search({ query: "Frontend", profile: "quick" }),
    (error) => error.code === "GATEWAY_UNAVAILABLE",
  );
  assert.equal(capCalls, 1);

  // Caller abort before discovery -> REQUEST_CANCELLED (408) with 0 HTTP calls
  capCalls = 0;
  const controller = new AbortController();
  controller.abort();
  const abortRuntime = makeGatewayRuntime(async () => {
    capCalls++;
    return Response.json(makeGreenhouseGatewayCaps());
  });
  await assert.rejects(
    () =>
      abortRuntime.validateRequest(
        { query: "Frontend", profile: "quick" },
        { signal: controller.signal },
      ),
    (error) => error.code === "REQUEST_CANCELLED" && error.status === 408,
  );
  assert.equal(capCalls, 0);

  // Expired injected deadline before discovery -> REQUEST_TIMEOUT (504) with 0 HTTP calls
  capCalls = 0;
  const nowMs = 1_765_000_000_000;
  const timeoutRuntime = makeGatewayRuntime(
    async () => {
      capCalls++;
      return Response.json(makeGreenhouseGatewayCaps());
    },
    { clock: { now: () => nowMs } },
  );
  await assert.rejects(
    () =>
      timeoutRuntime.validateRequest(
        { query: "Frontend", profile: "quick" },
        { deadlineAtMs: nowMs - 10 },
      ),
    (error) => error.code === "REQUEST_TIMEOUT" && error.status === 504,
  );
  assert.equal(capCalls, 0);
});
