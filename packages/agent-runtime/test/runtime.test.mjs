import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntimeError,
  POROS_VERSION,
  agentCapabilitiesResultSchema,
  agentSearchInputSchema,
  createAgentRuntime,
  listProvidersResultSchema,
  resolveExecutionConfig,
  searchResultSchema,
  validateRequestResultSchema,
} from "../dist/index.js";
import { z } from "zod";

test("resolveExecutionConfig enforces gateway default without silent fallback to direct", () => {
  assert.throws(
    () =>
      resolveExecutionConfig({
        env: {},
        defaultMode: "gateway",
        allowDirectMode: true,
        allowFixtureMode: true,
      }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "CONFIGURATION_ERROR" &&
      err.message.includes("POROS_GATEWAY_URL") &&
      err.message.includes("no fallback"),
  );

  const deferred = resolveExecutionConfig({
    env: {},
    defaultMode: "gateway",
    allowDirectMode: true,
    allowFixtureMode: true,
    deferMissingGatewayCredentials: true,
  });
  assert.equal(deferred.mode, "gateway");
  assert.equal(deferred.gateway, null);
  assert.ok(deferred.configError.includes("POROS_GATEWAY_URL"));

  assert.throws(
    () =>
      resolveExecutionConfig({
        env: { POROS_EXECUTION_MODE: "invalid" },
        defaultMode: "gateway",
        allowDirectMode: true,
        allowFixtureMode: true,
      }),
    (err) =>
      err instanceof AgentRuntimeError && err.code === "CONFIGURATION_ERROR",
  );

  const fixture = resolveExecutionConfig({
    env: { POROS_EXECUTION_MODE: "fixture" },
    defaultMode: "gateway",
    allowDirectMode: true,
    allowFixtureMode: true,
  });
  assert.equal(fixture.mode, "fixture");

  const direct = resolveExecutionConfig({
    env: {},
    defaultMode: "direct",
  });
  assert.equal(direct.mode, "direct");
});

test("all MCP-exposed Zod schemas convert cleanly to JSON Schema 2020-12", () => {
  for (const schema of [
    agentSearchInputSchema,
    searchResultSchema,
    listProvidersResultSchema,
    validateRequestResultSchema,
    agentCapabilitiesResultSchema,
  ]) {
    const jsonSchema = z.toJSONSchema(schema, { target: "draft-2020-12" });
    assert.equal(jsonSchema.type, "object");
  }
});

test("fixture mode executes deterministic search, lists providers safely, and rejects non-mock providers", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    availableExecutionModes: ["gateway", "direct", "fixture"],
  });

  const caps = runtime.getCapabilities();
  assert.equal(caps.porosVersion, POROS_VERSION);
  assert.equal(caps.executionMode, "fixture");
  assert.equal(caps.authentication.oauthSupported, false);
  assert.ok(caps.tools.some((t) => t.name === "poros_search"));

  const providers = await runtime.listProviders();
  assert.equal(providers.executionMode, "fixture");
  const mockEntry = providers.providers.find((p) => p.id === "mock");
  assert.equal(mockEntry?.status, "available");
  assert.equal(mockEntry?.authorized, true);
  const exaEntry = providers.providers.find((p) => p.id === "exa");
  assert.equal(exaEntry?.status, "disabled");
  const blocked = providers.providers.find((p) => p.id === "hiringcafe");
  assert.equal(blocked?.status, "blocked");
  assert.equal(blocked?.supported, false);

  const searchResult = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(searchResult.schemaVersion, 1);
  assert.equal(searchResult.metadata.status, "complete");
  assert.equal(searchResult.opportunities.length, 2);

  await assert.rejects(
    () => runtime.search({ query: "Frontend", providers: ["exa"] }),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
});

test("validateRequest diagnoses schema errors, forbidden credential keys, excessive limits, blocked providers, and scope-vs-budget shortfalls without dispatching HTTP", async () => {
  let fetchCalled = 0;
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_secret_test_token_1234567890",
        timeoutMs: 8000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    hostBounds: {
      maxProviders: 3,
      maxRequestBudget: 4,
      maxTotalRequestBudget: 6,
      maxResults: 25,
    },
    gatewayDeps: {
      fetch: async () => {
        fetchCalled++;
        throw new Error("Should not call fetch when checkGateway=false");
      },
    },
  });

  // 1. Forbidden top-level token and nested apiKey in providerOptions
  const forbidden = await runtime.validateRequest({
    query: "Engineer",
    providers: ["exa"],
    token: "pgw_attempt_override",
    providerOptions: {
      exa: { apiKey: "secret-key-attempt" },
    },
    checkGateway: false,
  });
  assert.equal(forbidden.valid, false);
  assert.ok(forbidden.issues.some((i) => i.code === "forbidden-input-field"));
  assert.ok(forbidden.issues.some((i) => i.code === "forbidden-option-key"));

  // 2. Scope-vs-budget shortfall (per-scope with 4 scopes under default requestBudget=3)
  const shortfall = await runtime.validateRequest({
    query: "TypeScript Engineer",
    providers: ["exa"],
    filters: { remote: true, unknownPolicy: "include" },
    providerOptions: {
      exa: {
        scopeStrategy: "per-scope",
        scopes: ["ats", "career-sites", "job-boards", "community"],
      },
    },
    execution: {
      requestBudget: 2,
    },
    checkGateway: false,
  });
  assert.equal(shortfall.valid, true);
  assert.equal(shortfall.validationScope.local, true);
  assert.equal(shortfall.validationScope.gateway, false);
  assert.ok(shortfall.issues.some((i) => i.code === "scope-budget-shortfall"));
  assert.equal(shortfall.planSummary?.providers[0]?.plannedUnits, 4);
  assert.equal(shortfall.planSummary?.providers[0]?.effectiveBudget, 2);
  assert.equal(shortfall.planSummary?.providers[0]?.budgetSufficient, false);

  // 3. Excessive execution budget & blocked provider
  const exceeded = await runtime.validateRequest({
    query: "Backend Engineer",
    providers: ["exa", "hiringcafe"],
    execution: {
      requestBudget: 20,
      maxResults: 200,
    },
    checkGateway: false,
  });
  assert.equal(exceeded.valid, false);
  assert.ok(exceeded.issues.some((i) => i.code === "blocked-provider"));
  assert.ok(exceeded.issues.some((i) => i.code === "limit-exceeded"));

  // 4. Search rejects excessive limits and forbidden fields before dispatch
  await assert.rejects(
    () =>
      runtime.search({
        query: "Backend Engineer",
        providers: ["exa"],
        execution: { requestBudget: 20 },
      }),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );

  await assert.rejects(
    () =>
      runtime.search({
        query: "Backend Engineer",
        providers: ["exa"],
        gatewayToken: "pgw_override_attempt",
      }),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );

  assert.equal(fetchCalled, 0);
});

test("gateway mode validates capabilities, enforces principal authz, preserves redaction, and propagates cancellation", async () => {
  const secretToken = "pgw_top_secret_principal_token_9999";
  let capabilitiesCalls = 0;
  let executeCalls = 0;

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: secretToken,
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/capabilities") {
          capabilitiesCalls++;
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${secretToken}`,
          );
          return new Response(
            JSON.stringify({
              apiVersion: "v1",
              principalId: "agent-alpha",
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
                maxRequestBodyBytes: 65536,
                maxResponseBodyBytes: 2097152,
                maxPageSize: 50,
                maxTimeoutMs: 10000,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname === "/v1/providers/mock/execute") {
          executeCalls++;
          // Simulate leaked token in error message to verify redaction
          return new Response(
            JSON.stringify({
              requestId: "req-1",
              error: {
                code: "QUOTA_EXCEEDED",
                message: `Quota exceeded for ${secretToken}`,
                retryable: false,
                retryAfterMs: 3600_000,
                source: "gateway",
                provider: "mock",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  // listProviders calls /v1/capabilities only (zero /execute calls)
  const listed = await runtime.listProviders();
  assert.equal(listed.principalId, "agent-alpha");
  assert.equal(
    listed.providers.find((p) => p.id === "mock")?.status,
    "available",
  );
  assert.equal(
    listed.providers.find((p) => p.id === "exa")?.status,
    "unauthorized",
  );
  assert.equal(capabilitiesCalls, 1);
  assert.equal(executeCalls, 0);

  // validateRequest distinguishes local vs gateway authorization without /execute calls
  const validated = await runtime.validateRequest({
    query: "Frontend",
    providers: ["exa"],
  });
  assert.equal(validated.valid, false);
  assert.equal(validated.validationScope.local, true);
  assert.equal(validated.validationScope.gateway, true);
  assert.ok(
    validated.issues.some(
      (i) => i.scope === "gateway" && i.code === "provider-unauthorized",
    ),
  );
  assert.equal(executeCalls, 0);

  // search handles quota exhaustion cleanly without leaking secretToken
  const quotaResult = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(quotaResult.metadata.status, "failed");
  assert.equal(quotaResult.errors[0]?.code, "rate-limited");
  assert.ok(!JSON.stringify(quotaResult).includes(secretToken));
  assert.equal(executeCalls, 1);

  // Pre-aborted signal propagates cancellation without dispatching
  const controller = new AbortController();
  controller.abort(new DOMException("Cancelled", "AbortError"));
  const cancelledResult = await runtime.search(
    { query: "Frontend", providers: ["mock"] },
    { signal: controller.signal },
  );
  assert.equal(cancelledResult.metadata.providers[0]?.stopReason, "cancelled");
  assert.equal(executeCalls, 1);
});

test("getCapabilities reports host-configured OAuth capability metadata without legacy v0.3 roadmap text", () => {
  const cases = [
    {
      name: "fixture default",
      options: { executionConfig: { mode: "fixture" } },
      expected: {
        required: false,
        scheme: "none",
        credentialSource: "none",
        oauthSupported: false,
      },
    },
    {
      name: "direct default",
      options: { executionConfig: { mode: "direct" } },
      expected: {
        required: false,
        scheme: "none",
        credentialSource: "none",
        oauthSupported: false,
      },
    },
    {
      name: "stdio gateway default",
      options: {
        executionConfig: {
          mode: "gateway",
          gateway: {
            baseUrl: "https://gateway.example.com",
            token: "pgw_cap_test_token_0123456789",
            timeoutMs: 5000,
            maxResponseBytes: 1024 * 1024,
          },
        },
      },
      expected: {
        required: true,
        scheme: "bearer-token",
        credentialSource: "runtime-environment",
        oauthSupported: false,
      },
    },
    {
      name: "HTTP bearer-only host",
      options: {
        executionConfig: { mode: "gateway", gateway: null },
        authMetadata: {
          required: true,
          scheme: "bearer-token",
          credentialSource: "http-authorization-header",
          oauthSupported: false,
        },
      },
      expected: {
        required: true,
        scheme: "bearer-token",
        credentialSource: "http-authorization-header",
        oauthSupported: false,
      },
    },
    {
      name: "HTTP oauth host",
      options: {
        executionConfig: { mode: "gateway", gateway: null },
        authMetadata: {
          required: true,
          scheme: "oauth",
          credentialSource: "http-authorization-header",
          oauthSupported: true,
        },
      },
      expected: {
        required: true,
        scheme: "oauth",
        credentialSource: "http-authorization-header",
        oauthSupported: true,
      },
    },
    {
      name: "HTTP hybrid host with Bearer caller keeps oauthSupported true",
      options: {
        executionConfig: { mode: "gateway", gateway: null },
        authMetadata: {
          required: true,
          scheme: "bearer-token",
          credentialSource: "http-authorization-header",
          oauthSupported: true,
        },
      },
      expected: {
        required: true,
        scheme: "bearer-token",
        credentialSource: "http-authorization-header",
        oauthSupported: true,
      },
    },
    {
      name: "explicit custom oauthExtensionBoundary is preserved",
      options: {
        executionConfig: { mode: "gateway", gateway: null },
        authMetadata: {
          required: true,
          scheme: "oauth",
          credentialSource: "http-authorization-header",
          oauthSupported: true,
          oauthExtensionBoundary:
            "OAuth 2.1 authentication is handled by the custom host.",
        },
      },
      expected: {
        required: true,
        scheme: "oauth",
        credentialSource: "http-authorization-header",
        oauthSupported: true,
        oauthExtensionBoundary:
          "OAuth 2.1 authentication is handled by the custom host.",
      },
    },
  ];

  for (const tc of cases) {
    const runtime = createAgentRuntime(tc.options);
    const caps = runtime.getCapabilities();
    const parsed = agentCapabilitiesResultSchema.parse(caps);
    assert.equal(parsed.authentication.required, tc.expected.required, tc.name);
    assert.equal(parsed.authentication.scheme, tc.expected.scheme, tc.name);
    assert.equal(
      parsed.authentication.credentialSource,
      tc.expected.credentialSource,
      tc.name,
    );
    assert.equal(
      parsed.authentication.oauthSupported,
      tc.expected.oauthSupported,
      tc.name,
    );
    assert.ok(parsed.authentication.oauthExtensionBoundary.length > 0, tc.name);
    if (tc.expected.oauthExtensionBoundary) {
      assert.equal(
        parsed.authentication.oauthExtensionBoundary,
        tc.expected.oauthExtensionBoundary,
        tc.name,
      );
    }
    assert.ok(
      !parsed.authentication.oauthExtensionBoundary.includes("v0.3"),
      `${tc.name} must not include legacy v0.3 text`,
    );
    assert.ok(
      !parsed.authentication.oauthExtensionBoundary.includes("OIDC"),
      `${tc.name} must not claim unimplemented OIDC support`,
    );
  }
});
