import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError, createAgentRuntime } from "../dist/index.js";
import { makeGatewayCapabilities } from "./validation-and-budgets-helpers.mjs";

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
