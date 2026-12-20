import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "../dist/index.js";

function makeGreenhouseGatewayCaps() {
  return {
    apiVersion: "v1",
    contractVersion: "1.2.0",
    principalId: "regression-principal",
    allowedProfiles: ["quick", "standard", "deep"],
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
  };
}

test("regression 1: Direct quick profile with valid caller Greenhouse boards selects greenhouse without unused-option warning", async () => {
  const fetchedUrls = [];
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
    providerDeps: {
      fetch: async (url) => {
        fetchedUrls.push(String(url));
        return Response.json({
          jobs: [
            {
              id: 101,
              internal_job_id: 201,
              title: "Frontend Engineer",
              company_name: "Stripe",
              absolute_url: "https://boards.greenhouse.io/stripe/jobs/101",
              location: { name: "Remote" },
              content: "<p>Build React apps</p>",
              first_published: "2026-12-01T00:00:00Z",
              updated_at: "2026-12-02T00:00:00Z",
            },
          ],
        });
      },
    },
  });

  const input = {
    query: "Frontend",
    profile: "quick",
    providerOptions: {
      greenhouse: { boards: ["stripe"] },
    },
  };

  const validation = await runtime.validateRequest(input);
  assert.equal(validation.valid, true);
  assert.deepEqual(
    validation.planSummary?.providers.map((p) => p.id),
    ["greenhouse"],
  );
  assert.equal(
    validation.issues.some((i) => i.code === "unused-provider-options"),
    false,
  );

  const result = await runtime.search(input);
  assert.equal(result.metadata.status, "complete");
  assert.deepEqual(
    result.metadata.providers.map((p) => p.provider),
    ["greenhouse"],
  );
  assert.ok(
    fetchedUrls.some((u) =>
      u.startsWith("https://boards-api.greenhouse.io/v1/boards/stripe/jobs"),
    ),
  );
});

test("regression 2: Gateway quick profile without Greenhouse boards skips Greenhouse and selects mock", async () => {
  const executePaths = [];
  const caps = makeGreenhouseGatewayCaps();
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_reg2_token_0123456789abcdef",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: {
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/capabilities") {
          return Response.json(caps);
        }
        executePaths.push(pathname);
        if (pathname === "/v1/providers/mock/execute") {
          return Response.json({
            requestId: "req-mock-reg2",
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
              timeoutMs: 5_000,
              quotaUnits: 1,
            },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  const input = { query: "Frontend", profile: "quick" };
  const validation = await runtime.validateRequest(input, {
    gatewayCapabilities: caps,
  });
  assert.equal(validation.valid, true);
  assert.deepEqual(
    validation.planSummary?.providers.map((p) => p.id),
    ["mock"],
  );
  assert.equal(executePaths.length, 0);

  const result = await runtime.search(input, { gatewayCapabilities: caps });
  assert.equal(result.metadata.status, "complete");
  assert.deepEqual(
    result.metadata.providers.map((p) => p.provider),
    ["mock"],
  );
  assert.deepEqual(executePaths, ["/v1/providers/mock/execute"]);
});

test("regression 3: Gateway profile validation without preloaded capabilities sends exactly one capability request", async () => {
  let capabilitiesCalls = 0;
  let executeCalls = 0;
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_reg3_token_0123456789abcdef",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: {
      fetch: async (url) => {
        const pathname = new URL(String(url)).pathname;
        if (pathname === "/v1/capabilities") {
          capabilitiesCalls++;
          const caps = makeGreenhouseGatewayCaps();
          return Response.json({
            ...caps,
            providers: caps.providers.filter((p) => p.id === "mock"),
          });
        }
        executeCalls++;
        return new Response("Unexpected execute call", { status: 500 });
      },
    },
  });

  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(capabilitiesCalls, 1);
  assert.equal(executeCalls, 0);
  assert.equal(validation.valid, true);
  assert.equal(validation.validationScope.gateway, true);
});

test("eligibility: all three profiles filter eligible candidates before capacity, handle empty/insufficient sets, and preserve order", async () => {
  const directRuntime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: { EXA_API_KEY: "test-exa", JOBO_API_KEY: "test-jobo" },
    defaultProviderOptions: {
      greenhouse: { boards: [] }, // invalid host default
    },
  });

  // quick picks first eligible in catalog order (exa)
  const quick = await directRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(quick.valid, true);
  assert.deepEqual(
    quick.planSummary?.providers.map((p) => p.id),
    ["exa"],
  );

  // standard skips invalid greenhouse default, picks exa, jobo, mock (3)
  const standard = await directRuntime.validateRequest({
    query: "Frontend",
    profile: "standard",
  });
  assert.equal(standard.valid, true);
  assert.deepEqual(
    standard.planSummary?.providers.map((p) => p.id),
    ["exa", "jobo", "mock"],
  );

  // deep allows up to 8, receives only 3 eligible (insufficient set still succeeds)
  const deep = await directRuntime.validateRequest({
    query: "Frontend",
    profile: "deep",
  });
  assert.equal(deep.valid, true);
  assert.deepEqual(
    deep.planSummary?.providers.map((p) => p.id),
    ["exa", "jobo", "mock"],
  );
  assert.equal(
    deep.planSummary?.providers.find((p) => p.id === "exa")?.strategy,
    "per-scope",
  );

  // Caller override repairs invalid host default for greenhouse
  const repaired = await directRuntime.validateRequest({
    query: "Frontend",
    profile: "standard",
    providerOptions: { greenhouse: { boards: ["acme"] } },
  });
  assert.equal(repaired.valid, true);
  assert.deepEqual(
    repaired.planSummary?.providers.map((p) => p.id),
    ["exa", "greenhouse", "jobo"],
  );

  // Caller override with jobspipe sandbox=true enables jobspipe without JOBSPIPE_API_KEY
  const sandboxRuntime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const sandbox = await sandboxRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
    providerOptions: { jobspipe: { sandbox: true } },
  });
  assert.equal(sandbox.valid, true);
  assert.deepEqual(
    sandbox.planSummary?.providers.map((p) => p.id),
    ["jobspipe"],
  );
});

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
      (i) => i.provider === "greenhouse" && i.code === "invalid-provider-options",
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

function makeMockExecuteResponse(requestId = "req-mock-op") {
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
      timeoutMs: 5_000,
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
        token: "pgw_opctx_default_0123456789abcdef",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
    ...extra,
  });
}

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

test("operation context: isolates principals across operations and retries after discovery failure", async () => {
  const seenTokens = [];
  let failOnce = true;
  const runtime = makeGatewayRuntime(async (url, init) => {
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    seenTokens.push(token);
    if (token === "pgw_flaky_token_0123456789abcdef" && failOnce) {
      failOnce = false;
      return new Response(
        JSON.stringify({
          error: { code: "UPSTREAM_UNAVAILABLE", message: "transient" },
        }),
        { status: 503, headers: { "content-type": "application/json" } },
      );
    }
    const base = makeGreenhouseGatewayCaps();
    return Response.json({
      ...base,
      principalId: token.includes("alpha") ? "principal-alpha" : "principal-beta",
      providers: base.providers.filter((p) => p.id === "mock"),
    });
  });

  const [alpha, beta] = await Promise.all([
    runtime.listProviders(
      { includeUnsupported: false },
      { gatewayToken: "pgw_alpha_token_0123456789abcdef" },
    ),
    runtime.listProviders(
      { includeUnsupported: false },
      { gatewayToken: "pgw_beta_token_0123456789abcdef" },
    ),
  ]);
  assert.equal(alpha.principalId, "principal-alpha");
  assert.equal(beta.principalId, "principal-beta");
  assert.equal(seenTokens.length, 2);

  // First call fails; subsequent call retries cleanly and succeeds (no sticky failure cache)
  await assert.rejects(
    () =>
      runtime.listProviders(
        { includeUnsupported: false },
        { gatewayToken: "pgw_flaky_token_0123456789abcdef" },
      ),
    (error) => error.code === "GATEWAY_UNAVAILABLE",
  );
  const retried = await runtime.listProviders(
    { includeUnsupported: false },
    { gatewayToken: "pgw_flaky_token_0123456789abcdef" },
  );
  assert.equal(retried.principalId, "principal-beta");
  assert.equal(seenTokens.length, 4);
});

