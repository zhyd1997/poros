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
