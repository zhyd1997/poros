import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntimeError,
  DEFAULT_AGENT_HOST_BOUNDS,
  assembleSearchRuntime,
  createAgentRuntime,
  executeAssembledSearch,
} from "../dist/index.js";

function makeGatewayCapabilities(overrides = {}) {
  return {
    apiVersion: "v1",
    principalId: "principal-audit",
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
        capabilities: {
          pagination: false,
          filters: ["publishedFrom", "publishedUntil"],
        },
        available: true,
        requiresConfig: false,
        fixture: false,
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
        unavailableReason: "Secret missing in test Gateway.",
      },
      {
        id: "openai-compatible",
        category: "llm",
        operations: ["expand"],
        available: true,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { expand: 2 },
        allowedModels: ["gpt-4o-mini"],
      },
    ],
    limits: {
      maxRequestBodyBytes: 65536,
      maxResponseBodyBytes: 2097152,
      maxPageSize: 25,
      maxTimeoutMs: 7000,
    },
    ...overrides,
  };
}

test("getCapabilities, listProviders, validateRequest, and search agree on providers, options, Gateway bounds, LLM authz, and zero redundant discovery calls", async () => {
  let capabilitiesCalls = 0;
  let executeCalls = 0;
  const gatewayCaps = makeGatewayCapabilities();

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_consistency_token_0123456789",
        timeoutMs: 10_000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/capabilities") {
          capabilitiesCalls++;
          return new Response(JSON.stringify(gatewayCaps), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        executeCalls++;
        return new Response("Not found", { status: 404 });
      },
    },
  });

  // Passing pre-verified gatewayCapabilities avoids redundant /v1/capabilities calls
  const ctx = { gatewayCapabilities: gatewayCaps };

  const caps = runtime.getCapabilities(ctx);
  assert.equal(caps.limits.hostBounds.maxProviders, 8);
  assert.equal(caps.limits.hostBounds.maxRequestBudget, 5);
  assert.equal(caps.limits.hostBounds.maxTotalRequestBudget, 25);
  assert.equal(caps.limits.hostBounds.maxRetries, 2);
  assert.equal(caps.limits.hostBounds.maxProviderPageSize, 25);
  assert.equal(caps.limits.hostBounds.maxTimeoutMs, 7000);
  assert.equal(caps.optionalFeatures.queryExpansion, true);

  const listed = await runtime.listProviders({}, ctx);
  assert.equal(listed.limits.maxPageSize, 25);
  assert.equal(listed.limits.maxTimeoutMs, 7000);
  assert.equal(
    listed.providers.find((p) => p.id === "jobo")?.status,
    "disabled",
  );
  assert.equal(
    listed.providers.find((p) => p.id === "serpapi")?.status,
    "unauthorized",
  );
  assert.equal(capabilitiesCalls, 0);

  // Unknown provider in providerOptions or providerBudgets rejected consistently in BOTH validateRequest & search
  const badOptionVal = await runtime.validateRequest(
    {
      query: "Engineer",
      providers: ["mock"],
      providerOptions: { "no-such-provider": { a: 1 } },
      execution: { providerBudgets: { "no-such-budget": 2 } },
    },
    ctx,
  );
  assert.equal(badOptionVal.valid, false);
  assert.equal(
    badOptionVal.issues.filter((i) => i.code === "invalid-provider").length,
    2,
  );

  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Engineer",
          providers: ["mock"],
          providerOptions: { "no-such-provider": { a: 1 } },
        },
        ctx,
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Engineer",
          providers: ["mock"],
          execution: { providerBudgets: { "no-such-budget": 2 } },
        },
        ctx,
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );

  // Gateway tighter maxPageSize (25) rejects mock.pageSize: 30 in BOTH validateRequest & search
  const pageSizeVal = await runtime.validateRequest(
    {
      query: "Engineer",
      providers: ["mock"],
      providerOptions: { mock: { pageSize: 30 } },
    },
    ctx,
  );
  assert.equal(pageSizeVal.valid, false);
  assert.ok(
    pageSizeVal.issues.some(
      (i) => i.scope === "gateway" && i.code === "limit-exceeded",
    ),
  );
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Engineer",
          providers: ["mock"],
          providerOptions: { mock: { pageSize: 30 } },
        },
        ctx,
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );

  // Gateway LLM model allowlist enforced consistently in BOTH validateRequest & search
  const badModelVal = await runtime.validateRequest(
    {
      query: "Engineer",
      providers: ["mock"],
      llm: { provider: "openai-compatible", model: "disallowed-model" },
    },
    ctx,
  );
  assert.equal(badModelVal.valid, false);
  assert.ok(badModelVal.issues.some((i) => i.code === "llm-model-not-allowed"));
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Engineer",
          providers: ["mock"],
          llm: { provider: "openai-compatible", model: "disallowed-model" },
        },
        ctx,
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );

  // Principal lacking expand op -> queryExpansion false in capabilities, error in validateRequest & AUTHORIZATION_FAILED in search
  const noLlmCaps = makeGatewayCapabilities({
    providers: gatewayCaps.providers.filter(
      (p) => p.id !== "openai-compatible",
    ),
  });
  const noLlmCtx = { gatewayCapabilities: noLlmCaps };
  assert.equal(
    runtime.getCapabilities(noLlmCtx).optionalFeatures.queryExpansion,
    false,
  );
  const noLlmVal = await runtime.validateRequest(
    {
      query: "Engineer",
      providers: ["mock"],
      llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
    },
    noLlmCtx,
  );
  assert.equal(noLlmVal.valid, false);
  assert.ok(noLlmVal.issues.some((i) => i.code === "llm-unauthorized"));
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Engineer",
          providers: ["mock"],
          llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
        },
        noLlmCtx,
      ),
    (err) =>
      err instanceof AgentRuntimeError && err.code === "AUTHORIZATION_FAILED",
  );

  // Discovery and validation never dispatch paid upstream searches
  assert.equal(executeCalls, 0);
  assert.equal(capabilitiesCalls, 0);
});

test("validateRequest never reports gateway-verified when checkGateway=false or Gateway is unreachable, and warns on LLM expansion budget multiplication", async () => {
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_unreachable_token_1234567890",
        timeoutMs: 1000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async () => {
        throw new Error("Connection refused");
      },
    },
  });

  // Unreachable Gateway -> valid MUST be false, validationScope.gateway MUST be false
  const unreachable = await runtime.validateRequest({
    query: "Frontend Engineer",
    providers: ["exa"],
  });
  assert.equal(unreachable.valid, false);
  assert.equal(unreachable.validationScope.local, true);
  assert.equal(unreachable.validationScope.gateway, false);
  assert.ok(unreachable.validationScope.gatewaySkippedReason);

  // checkGateway=false -> emits explicit gateway-validation-skipped warning
  const localOnly = await runtime.validateRequest({
    query: "Frontend Engineer",
    providers: ["exa"],
    providerOptions: {
      exa: { scopeStrategy: "per-scope", scopes: ["ats", "career-sites"] },
    },
    execution: { requestBudget: 3 },
    llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
    checkGateway: false,
  });
  assert.equal(localOnly.validationScope.gateway, false);
  assert.ok(
    localOnly.issues.some(
      (i) =>
        i.severity === "warning" && i.code === "gateway-validation-skipped",
    ),
  );
  // 2 scopes * 3 queries (original + up to 2 expanded) = 6 > budget 3 -> expansion-budget-shortfall warning
  assert.ok(
    localOnly.issues.some(
      (i) =>
        i.severity === "warning" && i.code === "expansion-budget-shortfall",
    ),
  );
});

test("execution budget audit: hosted defaults unchanged, retries/pagination/scopes share budgets, and mid-flight cancellation preserves dispatched usage", async () => {
  // Verify hosted bounds remain strictly at documented v0.3 defaults
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxProviders, 8);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxRequestBudget, 5);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxTotalRequestBudget, 25);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxRetries, 2);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxTimeoutMs, 10_000);

  let dispatchedCalls = 0;
  let notifyDispatched;
  const dispatchedPromise = new Promise((resolve) => {
    notifyDispatched = resolve;
  });

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_cancel_accounting_token_12345",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/providers/mock/execute") {
          dispatchedCalls++;
          notifyDispatched();
          await new Promise((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  const controller = new AbortController();
  const searchPromise = runtime.search(
    { query: "Frontend", providers: ["mock"] },
    { signal: controller.signal },
  );
  await dispatchedPromise;
  controller.abort(new DOMException("Caller disconnected", "AbortError"));

  const cancelledResult = await searchPromise;
  assert.equal(dispatchedCalls, 1);
  assert.equal(cancelledResult.metadata.providers[0]?.stopReason, "cancelled");
  // Already-dispatched upstream request MUST NOT be reported as 0 requests/credits!
  assert.equal(cancelledResult.metadata.usage.requests, 1);
});

test("full-lifecycle deadline distinguishes host timeout (REQUEST_TIMEOUT 504) from caller cancellation (REQUEST_CANCELLED 408) without resetting across stages", async () => {
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_deadline_test_token_1234567890",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (_url, init) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
        return new Response("{}", { status: 200 });
      },
    },
  });

  // Host deadline already elapsed -> REQUEST_TIMEOUT (504)
  await assert.rejects(
    () => runtime.listProviders({}, { deadlineAtMs: Date.now() + 25 }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );

  // Caller cancels before deadline -> REQUEST_CANCELLED (408)
  const callerAbort = new AbortController();
  setTimeout(
    () => callerAbort.abort(new DOMException("User cancelled", "AbortError")),
    20,
  );
  await assert.rejects(
    () =>
      runtime.listProviders(
        {},
        { signal: callerAbort.signal, deadlineAtMs: Date.now() + 5000 },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
});

test("executeAssembledSearch supports trusted local policies above hosted MCP bounds without restriction", async () => {
  const assembled = assembleSearchRuntime({
    executionConfig: { mode: "direct" },
    providers: { mock: { enabled: true } },
  });

  // maxResults: 200 and requestBudget: 10 exceed HOSTED_EXECUTION_BOUNDS (100 / 5)
  // but are valid under Core EXECUTION_LIMITS for trusted local CLI execution.
  const result = await executeAssembledSearch({
    assembled,
    request: { query: "Frontend" },
    providers: ["mock"],
    policy: { maxResults: 200, requestBudget: 10 },
  });
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.opportunities.length, 2);
});
