import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "../dist/index.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function greenhouseAndMockCaps(overrides = {}) {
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

function createGatewayRuntime({ fetchImpl, ...options } = {}) {
  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_v053_token",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
    ...options,
  });
}

function countingFetch(handler) {
  const counts = { capabilities: 0, execute: 0, other: 0 };
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/v1/capabilities") counts.capabilities++;
    else if (parsed.pathname.includes("/execute")) counts.execute++;
    else counts.other++;
    return handler(parsed, init, counts);
  };
  return { counts, fetchImpl };
}

test("direct quick profile selects Greenhouse when caller boards are valid", async () => {
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
    providerOptions: { greenhouse: { boards: ["stripe"] } },
  });
  assert.equal(validation.valid, true);
  assert.deepEqual(
    validation.planSummary.providers.map((p) => p.id),
    ["greenhouse"],
  );
  assert.equal(
    validation.issues.some(
      (issue) =>
        issue.code === "unused-provider-options" &&
        issue.provider === "greenhouse",
    ),
    false,
  );
});

test("gateway quick profile skips unconfigured Greenhouse and selects mock", async () => {
  const caps = greenhouseAndMockCaps();
  const { counts, fetchImpl } = countingFetch(async (parsed) => {
    if (parsed.pathname === "/v1/capabilities") return jsonResponse(caps);
    return new Response("Not found", { status: 404 });
  });
  const runtime = createGatewayRuntime({ fetchImpl });
  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(validation.valid, true);
  assert.deepEqual(
    validation.planSummary.providers.map((p) => p.id),
    ["mock"],
  );
  assert.equal(counts.execute, 0);
});

test("gateway profile validation without preloaded capabilities sends one capability request", async () => {
  const caps = greenhouseAndMockCaps({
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
  const { counts, fetchImpl } = countingFetch(async (parsed) => {
    if (parsed.pathname === "/v1/capabilities") return jsonResponse(caps);
    return new Response("Not found", { status: 404 });
  });
  const runtime = createGatewayRuntime({ fetchImpl });
  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(validation.valid, true);
  assert.deepEqual(
    validation.planSummary.providers.map((p) => p.id),
    ["mock"],
  );
  assert.equal(counts.capabilities, 1);
  assert.equal(counts.execute, 0);
});

test("profile eligibility covers all profiles, empty sets, and mixed explicit selections", async () => {
  const direct = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
  });
  for (const profile of ["quick", "standard", "deep"]) {
    const withBoards = await direct.validateRequest({
      query: "Frontend",
      profile,
      providerOptions: { greenhouse: { boards: ["stripe"] } },
    });
    assert.equal(withBoards.valid, true);
    assert.equal(withBoards.planSummary.providers[0]?.id, "greenhouse");
    if (profile === "quick") {
      assert.deepEqual(
        withBoards.planSummary.providers.map((p) => p.id),
        ["greenhouse"],
      );
    } else {
      assert.ok(withBoards.planSummary.providers.some((p) => p.id === "mock"));
    }
  }

  const invalidDefaults = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: {},
    defaultProviderOptions: { greenhouse: { boards: ["bad board"] } },
  });
  const invalid = await invalidDefaults.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(
    invalid.planSummary?.providers?.some((p) => p.id === "greenhouse") ?? false,
    false,
  );

  const overridden = await invalidDefaults.validateRequest({
    query: "Frontend",
    profile: "quick",
    providerOptions: { greenhouse: { boards: ["stripe"] } },
  });
  assert.equal(overridden.valid, true);
  assert.deepEqual(
    overridden.planSummary.providers.map((p) => p.id),
    ["greenhouse"],
  );

  const mixed = await direct.validateRequest({
    query: "Frontend",
    providers: ["greenhouse", "mock"],
    providerOptions: { greenhouse: { boards: ["stripe"] } },
  });
  assert.equal(mixed.valid, true);
  assert.deepEqual(mixed.planSummary.providers.map((p) => p.id).sort(), [
    "greenhouse",
    "mock",
  ]);

  const emptyCaps = greenhouseAndMockCaps({
    providers: [],
    allowedProfiles: ["quick", "standard", "deep"],
  });
  const emptyRuntime = createGatewayRuntime({
    fetchImpl: async (url) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/v1/capabilities")
        return jsonResponse(emptyCaps);
      return new Response("Not found", { status: 404 });
    },
  });
  const empty = await emptyRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(empty.valid, false);

  const disabledCaps = greenhouseAndMockCaps({
    providers: [
      {
        id: "greenhouse",
        category: "ats",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: false,
        requiresConfig: true,
        fixture: false,
        quotaUnits: { search: 1 },
        unavailableReason: "Greenhouse is disabled.",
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
  });
  const disabledRuntime = createGatewayRuntime({
    fetchImpl: async (url) => {
      const parsed = new URL(String(url));
      if (parsed.pathname === "/v1/capabilities") {
        return jsonResponse(disabledCaps);
      }
      return new Response("Not found", { status: 404 });
    },
  });
  const disabled = await disabledRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
    providerOptions: { greenhouse: { boards: ["stripe"] } },
  });
  assert.equal(disabled.valid, true);
  assert.deepEqual(
    disabled.planSummary.providers.map((p) => p.id),
    ["mock"],
  );

  const unauthorized = await disabledRuntime.validateRequest({
    query: "Frontend",
    providers: ["exa"],
  });
  assert.equal(unauthorized.valid, false);
  assert.ok(
    unauthorized.issues.some((issue) => issue.code === "provider-unauthorized"),
  );
});

test("gateway operations memoize capability discovery across success, rejection, cancel, and timeout", async () => {
  const caps = greenhouseAndMockCaps({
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

  const success = countingFetch(async (parsed) => {
    if (parsed.pathname === "/v1/capabilities") return jsonResponse(caps);
    return new Response("Not found", { status: 404 });
  });
  const successRuntime = createGatewayRuntime({ fetchImpl: success.fetchImpl });
  const listed = await successRuntime.listProviders();
  assert.equal(listed.principalId, "agent-alpha");
  assert.equal(success.counts.capabilities, 1);
  assert.equal(success.counts.execute, 0);

  const rejected = countingFetch(async (parsed) => {
    if (parsed.pathname === "/v1/capabilities") return jsonResponse(caps);
    return new Response("Not found", { status: 404 });
  });
  const rejectedRuntime = createGatewayRuntime({
    fetchImpl: rejected.fetchImpl,
  });
  const rejectedValidation = await rejectedRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
    providers: ["exa"],
  });
  assert.equal(rejectedValidation.valid, false);
  assert.equal(rejected.counts.capabilities, 1);
  assert.equal(rejected.counts.execute, 0);

  const cancelled = countingFetch(async (parsed) => {
    if (parsed.pathname === "/v1/capabilities") return jsonResponse(caps);
    return new Response("Not found", { status: 404 });
  });
  const cancelledRuntime = createGatewayRuntime({
    fetchImpl: cancelled.fetchImpl,
  });
  const controller = new AbortController();
  controller.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(
    () =>
      cancelledRuntime.validateRequest(
        { query: "Frontend", profile: "quick" },
        { signal: controller.signal },
      ),
    (err) => err?.code === "REQUEST_CANCELLED",
  );
  assert.equal(cancelled.counts.execute, 0);

  const timed = countingFetch(async (parsed) => {
    if (parsed.pathname === "/v1/capabilities") return jsonResponse(caps);
    return new Response("Not found", { status: 404 });
  });
  const timedRuntime = createGatewayRuntime({
    fetchImpl: timed.fetchImpl,
    clock: { now: () => 1_000 },
  });
  await assert.rejects(
    () =>
      timedRuntime.validateRequest(
        { query: "Frontend", profile: "quick" },
        { deadlineAtMs: 500 },
      ),
    (err) => err?.code === "REQUEST_TIMEOUT",
  );
  assert.equal(timed.counts.execute, 0);
});

test("capability discovery isolates principals and retries after a failed lookup", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    const auth = new Headers(init?.headers).get("authorization");
    seen.push(auth);
    if (
      auth === "Bearer pgw_fail_once" &&
      seen.filter((v) => v === auth).length === 1
    ) {
      throw new Error("temporary discovery failure");
    }
    const principalId =
      auth === "Bearer pgw_principal_b" ? "principal-b" : "principal-a";
    return jsonResponse(
      greenhouseAndMockCaps({
        principalId,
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
      }),
    );
  };

  const runtime = createGatewayRuntime({ fetchImpl });
  const first = await runtime.listProviders(
    {},
    { gatewayToken: "pgw_principal_a" },
  );
  const second = await runtime.listProviders(
    {},
    { gatewayToken: "pgw_principal_b" },
  );
  assert.equal(first.principalId, "principal-a");
  assert.equal(second.principalId, "principal-b");

  const failing = createGatewayRuntime({ fetchImpl });
  await assert.rejects(() =>
    failing.listProviders({}, { gatewayToken: "pgw_fail_once" }),
  );
  const recovered = await failing.listProviders(
    {},
    { gatewayToken: "pgw_fail_once" },
  );
  assert.equal(recovered.principalId, "principal-a");
});
