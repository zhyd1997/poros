import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntimeError,
  collectExecutionDiagnostics,
  collectRuntimeSecrets,
  createAgentRuntime,
  formatProviderPlanSummary,
  formatSearchErrorTarget,
  resolveExecutionConfig,
  resolveHostBounds,
  validateHostedProviderOptionCeilings,
  validatePolicyAgainstBounds,
} from "../dist/index.js";

const TOKEN = "pgw_coverage_token_0123456789";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function errorEnvelope(code, message, extra = {}) {
  return {
    requestId: "req-coverage-1",
    error: {
      code,
      message,
      retryable: extra.retryable ?? false,
      source: "gateway",
      usage: { upstreamDispatched: false, requests: 0 },
      ...extra,
    },
  };
}

function mockCaps() {
  return {
    apiVersion: "v1",
    principalId: "agent-coverage",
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
    contractVersion: "1.2.0",
  };
}

function gatewayRuntime(fetchImpl, extra = {}) {
  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: TOKEN,
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
    ...extra,
  });
}

test("AgentRuntimeError records optional retry, status, and details fields", () => {
  const error = new AgentRuntimeError({
    code: "RATE_LIMIT_EXCEEDED",
    message: "slow down",
    retryable: true,
    retryAfterMs: 1500,
    status: 429,
    details: { failureKind: "rate_limited" },
  });
  assert.equal(error.retryable, true);
  assert.equal(error.retryAfterMs, 1500);
  assert.equal(error.status, 429);
  assert.deepEqual(error.details, { failureKind: "rate_limited" });
});

test("resolveExecutionConfig covers missing token, deferred invalid URL, and rejected modes", () => {
  assert.throws(
    () =>
      resolveExecutionConfig({
        env: { POROS_GATEWAY_URL: "https://gateway.example.com" },
        defaultMode: "gateway",
      }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.message.includes("POROS_GATEWAY_TOKEN"),
  );

  const deferredToken = resolveExecutionConfig({
    env: { POROS_GATEWAY_URL: "https://gateway.example.com" },
    defaultMode: "gateway",
    deferMissingGatewayCredentials: true,
  });
  assert.equal(deferredToken.gateway, null);
  assert.match(deferredToken.configError, /POROS_GATEWAY_TOKEN/);

  const deferredInvalid = resolveExecutionConfig({
    env: {
      POROS_GATEWAY_URL: "http://gateway.example.com",
      POROS_GATEWAY_TOKEN: TOKEN,
    },
    defaultMode: "gateway",
    deferMissingGatewayCredentials: true,
  });
  assert.equal(deferredInvalid.gateway, null);
  assert.match(deferredInvalid.configError, /HTTPS/);

  assert.throws(
    () =>
      resolveExecutionConfig({
        env: {
          POROS_GATEWAY_URL: "not-a-url",
          POROS_GATEWAY_TOKEN: TOKEN,
        },
        defaultMode: "gateway",
      }),
    (err) =>
      err instanceof AgentRuntimeError && err.code === "CONFIGURATION_ERROR",
  );

  assert.throws(
    () =>
      resolveExecutionConfig({
        overrideMode: "direct",
        defaultMode: "gateway",
        allowDirectMode: false,
      }),
    (err) =>
      err instanceof AgentRuntimeError && err.code === "CONFIGURATION_ERROR",
  );

  const gateway = resolveExecutionConfig({
    env: {
      POROS_EXECUTION_MODE: "gateway",
      POROS_GATEWAY_URL: "https://gateway.example.com/",
      POROS_GATEWAY_TOKEN: TOKEN,
    },
    defaultMode: "direct",
  });
  assert.equal(gateway.mode, "gateway");
  assert.equal(gateway.gateway.baseUrl, "https://gateway.example.com");
});

test("collectRuntimeSecrets and diagnostic formatters cover gateway, direct, and plan shapes", () => {
  const gatewaySecrets = collectRuntimeSecrets({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: TOKEN,
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    extraSecrets: ["extra-secret", null, undefined],
  });
  assert.ok(gatewaySecrets.includes(TOKEN));
  assert.ok(gatewaySecrets.includes("extra-secret"));

  const directSecrets = collectRuntimeSecrets({
    executionConfig: { mode: "direct" },
    directEnv: {
      EXA_API_KEY: "exa-secret",
      OPENAI_API_KEY: "openai-secret",
    },
  });
  assert.ok(directSecrets.includes("exa-secret"));
  assert.ok(directSecrets.includes("openai-secret"));

  assert.equal(formatSearchErrorTarget({}), "query-expansion");
  assert.equal(formatSearchErrorTarget({ provider: "exa" }), "exa");
  assert.equal(
    formatSearchErrorTarget({ provider: "greenhouse", scope: "board-a" }),
    "greenhouse [board-a]",
  );

  assert.equal(
    formatProviderPlanSummary({
      provider: "mock",
      status: "complete",
      stopReason: "exhausted",
      retrieved: 1,
      valid: 1,
      usage: { requests: 1, retries: 0 },
    }),
    null,
  );
  assert.match(
    formatProviderPlanSummary({
      provider: "greenhouse",
      status: "partial",
      stopReason: "budget",
      retrieved: 1,
      valid: 1,
      strategy: "scoped",
      scopes: [
        { scope: "a", status: "complete", stopReason: "exhausted" },
        { scope: "b", status: "skipped", stopReason: "budget" },
        { scope: "c", status: "failed", stopReason: "timeout" },
      ],
      usage: { requests: 1, retries: 0 },
    }),
    /skipped: b \(budget\).*failed: c \(timeout\)/,
  );
  assert.equal(
    formatProviderPlanSummary({
      provider: "exa",
      status: "partial",
      stopReason: "budget",
      retrieved: 1,
      valid: 1,
      configuredScopes: ["web"],
      plannedUnits: 4,
      executedUnits: 1,
      usage: { requests: 1, retries: 0 },
    }),
    null,
  );
  assert.match(
    formatProviderPlanSummary({
      provider: "exa",
      status: "partial",
      stopReason: "budget",
      retrieved: 1,
      valid: 1,
      strategy: "plain",
      configuredScopes: ["web"],
      plannedUnits: 4,
      executedUnits: 1,
      usage: { requests: 1, retries: 0 },
    }),
    /scopes: web.*1\/4 units/,
  );

  const diagnostics = collectExecutionDiagnostics({
    errors: [{ provider: "exa", code: "unauthorized" }, { code: "timeout" }],
    metadata: {
      providers: [
        {
          provider: "mock",
          status: "complete",
          stopReason: "exhausted",
          usage: { requests: 1, retries: 0 },
        },
        {
          provider: "exa",
          status: "failed",
          stopReason: "unauthorized",
          strategy: "scoped",
          scopes: [{ scope: "web", status: "failed", stopReason: "timeout" }],
          usage: { requests: 1, retries: 0 },
        },
        {
          provider: "jobo",
          status: "partial",
          stopReason: "budget",
          usage: { requests: 1, retries: 0 },
        },
      ],
      responseLimit: {
        limited: true,
        maxResponseBytes: 4096,
        returnedCount: 1,
        originalCount: 3,
        omittedCount: 2,
      },
      resultLimit: {
        limited: true,
        maxResults: 1,
        returnedCount: 1,
        totalMatched: 4,
        omittedCount: 3,
      },
    },
  });
  assert.deepEqual(diagnostics.errorLines, [
    "exa — unauthorized",
    "query-expansion — timeout",
  ]);
  assert.equal(diagnostics.providerWarnings.length, 2);
  assert.match(diagnostics.responseLimitNotice, /response byte budget/);
  assert.match(diagnostics.resultLimitNotice, /maxResults/);
});

test("host bound helpers clamp overrides and report hosted option ceilings", () => {
  const bounds = resolveHostBounds({
    maxConcurrency: 0,
    maxProviders: 0,
    maxDeadlineMs: 1,
    maxRequestBytes: 10,
    maxResponseBytes: 10,
    maxTextSummaryChars: 10,
    maxVerificationRequests: 0,
    allowLlmExpansion: false,
    providerMaxTimeouts: { mock: 2500 },
  });
  assert.equal(bounds.maxProviders, 1);
  assert.equal(bounds.allowLlmExpansion, false);
  assert.equal(bounds.providerMaxTimeouts.mock, 2500);

  const policy = validatePolicyAgainstBounds(
    {
      requestBudget: bounds.maxRequestBudget + 1,
      providerBudgets: { mock: bounds.maxRequestBudget + 1 },
      providerTimeouts: { mock: 60_000 },
      maxCandidates: 1,
      maxResults: 5,
      timeoutMs: bounds.maxTimeoutMs,
      deadlineMs: 100,
    },
    bounds,
  );
  assert.ok(policy.issues.some((issue) => issue.code === "limit-exceeded"));
  assert.ok(policy.issues.some((issue) => issue.code === "budget-conflict"));

  const ceilingIssues = validateHostedProviderOptionCeilings(
    "greenhouse",
    { boards: Array.from({ length: 21 }, (_, i) => `board-${i}`) },
    10,
  );
  assert.ok(ceilingIssues.length > 0);
  assert.deepEqual(
    validateHostedProviderOptionCeilings("mock", undefined, 10),
    [],
  );
});

test("Gateway capability failures map to structured runtime errors without leaking tokens", async () => {
  const cases = [
    ["AUTHENTICATION_FAILED", 401, "AUTHENTICATION_FAILED"],
    ["AUTHORIZATION_FAILED", 403, "AUTHORIZATION_FAILED"],
    ["PROTOCOL_INCOMPATIBLE", 409, "PROTOCOL_INCOMPATIBLE"],
    ["RATE_LIMIT_EXCEEDED", 429, "RATE_LIMIT_EXCEEDED"],
    ["QUOTA_EXCEEDED", 429, "QUOTA_EXCEEDED"],
    ["REQUEST_CANCELLED", 408, "REQUEST_CANCELLED"],
    ["PROVIDER_TIMEOUT", 504, "REQUEST_TIMEOUT"],
    ["PROVIDER_UNAVAILABLE", 503, "GATEWAY_UNAVAILABLE"],
    ["UPSTREAM_UNAVAILABLE", 503, "GATEWAY_UNAVAILABLE"],
    ["UPSTREAM_INVALID_RESPONSE", 502, "EXECUTION_FAILED"],
    ["INTERNAL_ERROR", 500, "EXECUTION_FAILED"],
  ];

  for (const [gatewayCode, status, runtimeCode] of cases) {
    const runtime = gatewayRuntime(async () =>
      jsonResponse(
        errorEnvelope(gatewayCode, `upstream ${TOKEN}`, {
          retryable: gatewayCode === "RATE_LIMIT_EXCEEDED",
          retryAfterMs: 2000,
          timeoutStage: "upstream_provider",
        }),
        status,
      ),
    );
    await assert.rejects(
      () => runtime.listProviders(),
      (err) =>
        err instanceof AgentRuntimeError &&
        err.code === runtimeCode &&
        !String(err.message).includes(TOKEN),
    );
  }

  const transport = gatewayRuntime(async () => {
    throw new Error(`socket failed ${TOKEN}`);
  });
  await assert.rejects(
    () => transport.listProviders(),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "GATEWAY_UNAVAILABLE" &&
      !String(err.message).includes(TOKEN),
  );
});

test("Gateway search maps thrown execute failures and preserves partial provider errors", async () => {
  const runtime = gatewayRuntime(async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/v1/capabilities") {
      return jsonResponse(mockCaps());
    }
    return new Response("not-json", {
      status: 200,
      headers: { "Content-Type": "text/plain" },
    });
  });

  const failed = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(failed.metadata.status, "failed");
  assert.ok(failed.errors.length > 0);
  assert.ok(!JSON.stringify(failed).includes(TOKEN));

  const throwing = gatewayRuntime(async (url) => {
    const parsed = new URL(String(url));
    if (parsed.pathname === "/v1/capabilities") {
      return jsonResponse(mockCaps());
    }
    throw new Error(`execute transport failed ${TOKEN}`);
  });
  const transportFailed = await throwing.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(transportFailed.metadata.status, "failed");
  assert.ok(!JSON.stringify(transportFailed).includes(TOKEN));

  const cancelled = new AbortController();
  cancelled.abort(new DOMException("Cancelled", "AbortError"));
  await assert.rejects(
    () => runtime.listProviders({}, { signal: cancelled.signal }),
    (err) =>
      err instanceof AgentRuntimeError && err.code === "REQUEST_CANCELLED",
  );
});
