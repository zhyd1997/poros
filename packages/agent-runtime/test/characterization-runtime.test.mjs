import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError, createAgentRuntime } from "../dist/index.js";

function gatewayCaps(overrides = {}) {
  return {
    apiVersion: "v1",
    principalId: "agent-alpha",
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
      maxRequestBodyBytes: 65536,
      maxResponseBodyBytes: 2097152,
      maxPageSize: 50,
      maxTimeoutMs: 10000,
    },
    contractVersion: "1.2.0",
    ...overrides,
  };
}

function createGatewayRuntime(fetchImpl) {
  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_characterization_token",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
  });
}

test("characterization: fixture profiles stay mock-only even with Greenhouse boards", async () => {
  const runtime = createAgentRuntime({ executionConfig: { mode: "fixture" } });
  for (const profile of ["quick", "standard", "deep"]) {
    const validation = await runtime.validateRequest({
      query: "Frontend",
      profile,
      providerOptions: { greenhouse: { boards: ["stripe"] } },
    });
    assert.equal(validation.valid, true);
    assert.deepEqual(
      validation.planSummary.providers.map((p) => p.id),
      ["mock"],
    );
    assert.ok(
      validation.issues.some(
        (issue) =>
          issue.code === "unused-provider-options" &&
          issue.provider === "greenhouse",
      ),
    );
  }
});

test("characterization: Direct listProviders keeps Greenhouse requires-config without defaults", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const listed = await runtime.listProviders();
  const greenhouse = listed.providers.find((p) => p.id === "greenhouse");
  const mock = listed.providers.find((p) => p.id === "mock");
  assert.equal(greenhouse?.status, "requires-config");
  assert.equal(greenhouse?.available, false);
  assert.equal(mock?.status, "available");
});

test("characterization: unknown and unused provider options keep existing diagnostics", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const unknown = await runtime.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    providerOptions: { "no-such-provider": { boards: ["stripe"] } },
  });
  assert.equal(unknown.valid, false);
  assert.ok(unknown.issues.some((issue) => issue.code === "invalid-provider"));

  const unused = await runtime.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    providerOptions: { greenhouse: { boards: ["stripe"] } },
  });
  assert.equal(unused.valid, true);
  assert.ok(
    unused.issues.some(
      (issue) =>
        issue.code === "unused-provider-options" &&
        issue.provider === "greenhouse",
    ),
  );
});

test("characterization: explicit Greenhouse without boards fails with existing setup diagnostics", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const validation = await runtime.validateRequest({
    query: "Frontend",
    providers: ["greenhouse"],
  });
  assert.equal(validation.valid, false);
  assert.ok(
    validation.issues.some(
      (issue) =>
        issue.provider === "greenhouse" &&
        issue.code === "invalid-provider-options",
    ),
  );
  await assert.rejects(
    () => runtime.search({ query: "Frontend", providers: ["greenhouse"] }),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
});

test("characterization: Gateway profile authorization requires capabilities when checkGateway is false", async () => {
  const runtime = createGatewayRuntime(async () => {
    throw new Error("capabilities must not be fetched");
  });
  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
    checkGateway: false,
  });
  assert.equal(validation.valid, false);
  assert.ok(
    validation.issues.some((issue) =>
      issue.message.includes(
        "Profile authorization requires Gateway capabilities.",
      ),
    ),
  );
});

test("characterization: explicit Gateway searches do not execute paid provider calls during validation", async () => {
  let capabilitiesCalls = 0;
  let executeCalls = 0;
  const caps = gatewayCaps({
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
  });
  const runtime = createGatewayRuntime(async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/v1/capabilities") {
      capabilitiesCalls++;
      return new Response(JSON.stringify(caps), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    executeCalls++;
    return new Response("Not found", { status: 404 });
  });
  const validation = await runtime.validateRequest({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(validation.valid, true);
  assert.equal(capabilitiesCalls, 1);
  assert.equal(executeCalls, 0);
});

test("characterization: preloaded Gateway capabilities skip network discovery", async () => {
  let capabilitiesCalls = 0;
  const caps = gatewayCaps();
  const runtime = createGatewayRuntime(async () => {
    capabilitiesCalls++;
    return new Response("unexpected", { status: 500 });
  });
  const listed = await runtime.listProviders({}, { gatewayCapabilities: caps });
  assert.equal(listed.principalId, "agent-alpha");
  const validation = await runtime.validateRequest(
    { query: "Frontend", providers: ["mock"] },
    { gatewayCapabilities: caps },
  );
  assert.equal(validation.valid, true);
  assert.equal(capabilitiesCalls, 0);
});
