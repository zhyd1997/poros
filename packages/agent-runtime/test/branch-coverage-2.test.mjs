import assert from "node:assert/strict";
import test from "node:test";
import {
  COVERAGE_TOKEN,
  coverageGatewayConfig,
  diagnosticsFixture,
  gatewayErrorCases,
  gatewayErrorResponse,
  plainPlanSummary,
  skippedPlanSummary,
} from "./fixtures/branch-coverage-runtime.mjs";

test("AgentRuntime covers config errors, secrets, diagnostic formatters, Gateway error mappings, input validation, and verification", async () => {
  const {
    AgentRuntimeError,
    collectExecutionDiagnostics,
    collectRuntimeSecrets,
    createAgentRuntime,
    executeAssembledSearch,
    formatProviderPlanSummary,
    formatSearchErrorTarget,
    resolveExecutionConfig,
    resolveHostBounds,
  } = await import("../dist/index.js");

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
      POROS_GATEWAY_TOKEN: COVERAGE_TOKEN,
    },
    defaultMode: "gateway",
    deferMissingGatewayCredentials: true,
  });
  assert.equal(deferredInvalid.gateway, null);
  assert.match(deferredInvalid.configError, /HTTPS/);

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
  const gwCfg = resolveExecutionConfig({
    env: {
      POROS_EXECUTION_MODE: "gateway",
      POROS_GATEWAY_URL: "https://gateway.example.com/",
      POROS_GATEWAY_TOKEN: COVERAGE_TOKEN,
    },
    defaultMode: "direct",
  });
  assert.equal(gwCfg.mode, "gateway");
  assert.equal(gwCfg.gateway.baseUrl, "https://gateway.example.com");

  const gwSecrets = collectRuntimeSecrets({
    executionConfig: gwCfg,
    extraSecrets: ["extra-secret", null, undefined],
  });
  assert.ok(gwSecrets.includes(COVERAGE_TOKEN));
  assert.ok(gwSecrets.includes("extra-secret"));

  const directSecrets = collectRuntimeSecrets({
    executionConfig: { mode: "direct" },
    directEnv: { EXA_API_KEY: "exa-secret", OPENAI_API_KEY: "openai-secret" },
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
    formatProviderPlanSummary(skippedPlanSummary),
    /skipped: b \(budget\).*failed: c \(timeout\)/,
  );
  assert.match(
    formatProviderPlanSummary(plainPlanSummary),
    /scopes: web.*1\/4 units/,
  );

  const diagnostics = collectExecutionDiagnostics(diagnosticsFixture);
  assert.deepEqual(diagnostics.errorLines, [
    "exa — unauthorized",
    "query-expansion — timeout",
  ]);
  assert.equal(diagnostics.providerWarnings.length, 2);
  assert.match(diagnostics.responseLimitNotice, /response byte budget/);
  assert.match(diagnostics.resultLimitNotice, /maxResults/);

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

  for (const [gwCode, status, rtCode] of gatewayErrorCases) {
    const rt = createAgentRuntime({
      executionConfig: coverageGatewayConfig(COVERAGE_TOKEN),
      gatewayDeps: {
        fetch: async () => gatewayErrorResponse(gwCode, status, COVERAGE_TOKEN),
      },
    });
    await assert.rejects(
      () => rt.listProviders(),
      (err) =>
        err instanceof AgentRuntimeError &&
        err.code === rtCode &&
        !String(err.message).includes(COVERAGE_TOKEN),
    );
  }

  const transportRt = createAgentRuntime({
    executionConfig: coverageGatewayConfig(COVERAGE_TOKEN),
    gatewayDeps: {
      fetch: async () => {
        throw new Error(`socket failed ${COVERAGE_TOKEN}`);
      },
    },
  });
  await assert.rejects(
    () => transportRt.listProviders(),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "GATEWAY_UNAVAILABLE" &&
      !String(err.message).includes(COVERAGE_TOKEN),
  );

  const restrictedRt = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    hostBounds: {
      allowPublicationVerification: false,
      allowLlmExpansion: false,
      maxResponseBytes: 8_192,
      maxVerificationRequests: 2,
    },
  });
  const big = await restrictedRt.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    padding: "x".repeat(140_000),
  });
  assert.equal(big.valid, false);
  assert.equal(big.issues[0]?.code, "payload-too-large");

  const circular = {};
  circular.self = circular;
  const nonJson = await restrictedRt.validateRequest(circular);
  assert.equal(nonJson.valid, false);
  assert.ok(nonJson.issues.some((i) => i.code === "invalid-schema"));

  const restrictedVal = await restrictedRt.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    response: { maxResponseBytes: 32_768 },
    verification: { enabled: true, maxRequests: 5 },
    llm: { provider: "mock", model: "test" },
    execution: {
      providerBudgets: { exa: 2 },
      providerTimeouts: { exa: 2_000 },
    },
  });
  assert.equal(restrictedVal.valid, false);
  assert.ok(
    restrictedVal.issues.some((i) => i.path === "response.maxResponseBytes"),
  );
  assert.ok(restrictedVal.issues.some((i) => i.path === "verification"));
  assert.ok(restrictedVal.issues.some((i) => i.path === "llm"));
  assert.ok(
    restrictedVal.issues.some(
      (i) => i.path === "execution.providerBudgets.exa",
    ),
  );
  assert.ok(
    restrictedVal.issues.some(
      (i) => i.path === "execution.providerTimeouts.exa",
    ),
  );

  const verRt = createAgentRuntime({
    executionConfig: { mode: "fixture" },
    hostBounds: { maxVerificationRequests: 2 },
    publicationVerifier: {
      verify: async () => ({
        status: "verified",
        requests: 1,
        listingAvailability: "open",
        publishedAt: "2026-12-01T00:00:00.000Z",
      }),
    },
  });
  const verVal = await verRt.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    verification: { enabled: true, maxRequests: 5 },
    llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
  });
  assert.equal(verVal.valid, false);
  assert.ok(verVal.issues.some((i) => i.path === "verification.maxRequests"));
  assert.ok(verVal.issues.some((i) => i.path === "llm.provider"));

  const verSearch = await verRt.search({
    query: "Frontend",
    providers: ["mock"],
    verification: { enabled: true, maxRequests: 1, timeoutMs: 1_000 },
  });
  assert.equal(verSearch.metadata.status, "complete");

  await assert.rejects(
    () =>
      executeAssembledSearch({
        request: { query: "Frontend" },
        providers: ["mock"],
      }),
    (err) =>
      err instanceof AgentRuntimeError && err.code === "CONFIGURATION_ERROR",
  );
});
