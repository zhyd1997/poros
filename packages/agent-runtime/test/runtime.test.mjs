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
