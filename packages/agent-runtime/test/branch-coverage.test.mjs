import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntime,
  computeOpportunityId,
  projectSearchResult,
} from "../dist/index.js";

function makeFullJob(overrides = {}) {
  return {
    title: "Staff Platform Engineer",
    company: "Acme Corp",
    excerpt: "A".repeat(500),
    locations: ["San Francisco, US", "Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    seniority: "staff",
    language: "en",
    salary: { min: 180000, max: 240000, currency: "USD", period: "year" },
    publishedAt: "2026-12-01T12:00:00Z",
    publishedWindow: {
      earliest: "2026-12-01T00:00:00Z",
      latest: "2026-12-01T23:59:59Z",
      precision: "day",
      basis: "provider-timestamp",
    },
    listingAvailability: "open",
    geoRestrictions: ["US", "CA"],
    geoEligibility: {
      worldwide: false,
      allowedCountries: ["US", "CA"],
      excludedCountries: ["FR"],
      allowedRegions: ["US-CA"],
      exclusionsConfirmed: true,
    },
    visaSponsorship: true,
    timezones: ["UTC-8", "UTC-5"],
    workingHourOverlap: ["09:00-12:00 UTC"],
    applicationUrl:
      "https://jobs.example.test/role/42?utm_source=test&keep=1#frag",
    sources: Array.from({ length: 8 }, (_, idx) => ({
      provider: idx === 1 ? "mock" : `p${idx}`,
      url:
        idx === 1
          ? "https://jobs.example.test/role/42"
          : `https://p${idx}.example.test/${idx}`,
      postingId: idx === 1 ? "id-0" : `id-${idx}`,
      evidence: Array.from({ length: 6 }, () => ({
        field: "title",
        excerpt: "E".repeat(260),
        source: "provider",
        confidence: "high",
      })),
    })),
    fieldStates: {
      publishedAt: "confirmed",
      salary: "uncertain",
      locations: "conflicting",
      remoteEligible: "confirmed",
    },
    ...overrides,
  };
}

function makeResult(jobOverrides = {}, itemOverrides = {}) {
  return {
    schemaVersion: 1,
    query: "engineer",
    opportunities: [
      {
        job: makeFullJob(jobOverrides),
        score: 0.91,
        matchStatus: "confirmed",
        temporalStatus: "fresh",
        uncertainFields: ["salary"],
        ...itemOverrides,
      },
    ],
    metadata: {
      status: "complete",
      providersQueried: ["mock"],
      providerExecutions: [],
      errors: [],
      warnings: [],
      totalCandidates: 1,
      totalMatched: 1,
      returnedCount: 1,
      truncated: false,
      elapsedMs: 1,
    },
  };
}

test("computeOpportunityId handles tracking params, trailing slashes, sourceKey, and title fallback", () => {
  const j1 = makeFullJob({
    applicationUrl:
      "https://JOBS.example.test/role/42/?keep=1&utm_medium=email#x",
  });
  const j2 = makeFullJob({
    applicationUrl: "https://jobs.example.test/role/42?keep=1",
  });
  assert.equal(computeOpportunityId(j1), computeOpportunityId(j2));

  const jFallbackSource = makeFullJob({ applicationUrl: null });
  assert.match(computeOpportunityId(jFallbackSource), /^opp_[0-9a-f]{16}$/);

  const jNoUrl = makeFullJob({ applicationUrl: null, sources: [] });
  assert.match(computeOpportunityId(jNoUrl), /^opp_[0-9a-f]{16}$/);
});

test("projectSearchResult covers undefined, full, standard, and compact projections with rich and sparse fields", () => {
  const base = makeResult();
  assert.equal(projectSearchResult(base, undefined), base);

  const full = projectSearchResult(base, "full");
  assert.equal(full.metadata.projection, "full");
  assert.match(full.opportunities[0].job.id, /^opp_/);

  const standard = projectSearchResult(base, "standard");
  assert.equal(standard.metadata.projection, "standard");
  assert.ok(standard.opportunities[0].job.excerpt.length <= 320);
  assert.ok(standard.opportunities[0].job.sources[0].evidence.length <= 4);

  const compact = projectSearchResult(base, "compact");
  assert.equal(compact.metadata.projection, "compact");
  assert.equal(compact.opportunities[0].job.salary.min, 180000);
  assert.equal(
    compact.opportunities[0].job.geoEligibility.exclusionsConfirmed,
    true,
  );
  assert.equal(compact.opportunities[0].job.sources.length, 6);
  assert.deepEqual(compact.opportunities[0].conflicts, ["locations"]);
  assert.equal(
    compact.opportunities[0].job.fieldStates.publishedAt,
    "confirmed",
  );
  assert.equal(
    compact.opportunities[0].job.fieldStates.remoteEligible,
    undefined,
  );

  // Sparse job (nulls/empty arrays/missing optional fields)
  const sparse = makeResult(
    {
      seniority: undefined,
      language: undefined,
      salary: null,
      publishedWindow: undefined,
      listingAvailability: undefined,
      geoRestrictions: [],
      geoEligibility: undefined,
      visaSponsorship: null,
      timezones: [],
      workingHourOverlap: [],
      fieldStates: undefined,
      excerpt: null,
    },
    { temporalStatus: undefined, uncertainFields: [] },
  );
  const compactSparse = projectSearchResult(sparse, "compact");
  assert.equal(compactSparse.opportunities[0].job.salary, undefined);
  assert.equal(compactSparse.opportunities[0].job.geoEligibility, undefined);
  assert.equal(compactSparse.opportunities[0].conflicts, undefined);
  assert.equal(
    projectSearchResult(sparse, "standard").opportunities[0].job.excerpt,
    null,
  );

  // Worldwide geoEligibility & partial salary
  const partial = makeResult({
    salary: { min: null, max: null, currency: null, period: null },
    geoEligibility: {
      worldwide: true,
      allowedCountries: [],
      excludedCountries: [],
      allowedRegions: [],
    },
  });
  const compactPartial = projectSearchResult(partial, "compact");
  assert.equal(compactPartial.opportunities[0].job.salary, undefined);
  assert.deepEqual(compactPartial.opportunities[0].job.geoEligibility, {
    worldwide: true,
  });
});

test("AgentRuntime covers fixture search with projection, response byte budget, and validation edge cases", async () => {
  const runtime = new AgentRuntime({
    executionConfig: { mode: "fixture" },
    bounds: { maxResponseBytes: 8_192 },
  });
  const res = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
    response: { projection: "compact", maxResponseBytes: 4_096 },
  });
  assert.equal(res.metadata.projection, "compact");
  assert.equal(res.metadata.status, "complete");

  const validation = await runtime.validateRequest({
    query: "Frontend",
    providers: ["greenhouse"],
    profile: "quick",
    execution: { maxCandidates: 5, maxResults: 10 },
  });
  assert.equal(validation.valid, false);
  assert.ok(validation.issues.length > 0);
});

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

  const TOKEN = "pgw_coverage_token_0123456789";

  // resolveExecutionConfig error paths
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
      POROS_GATEWAY_TOKEN: TOKEN,
    },
    defaultMode: "direct",
  });
  assert.equal(gwCfg.mode, "gateway");
  assert.equal(gwCfg.gateway.baseUrl, "https://gateway.example.com");

  // collectRuntimeSecrets & diagnostic formatters
  const gwSecrets = collectRuntimeSecrets({
    executionConfig: gwCfg,
    extraSecrets: ["extra-secret", null, undefined],
  });
  assert.ok(gwSecrets.includes(TOKEN));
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

  // resolveHostBounds clamps extreme overrides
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

  // All 11 Gateway capability failure mappings redact TOKEN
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
  for (const [gwCode, status, rtCode] of cases) {
    const rt = createAgentRuntime({
      executionConfig: {
        mode: "gateway",
        gateway: {
          baseUrl: "https://gateway.example.com",
          token: TOKEN,
          timeoutMs: 5000,
          maxResponseBytes: 2 * 1024 * 1024,
        },
      },
      gatewayDeps: {
        fetch: async () =>
          Response.json(
            {
              requestId: "req-err",
              error: {
                code: gwCode,
                message: `upstream ${TOKEN}`,
                retryable: gwCode === "RATE_LIMIT_EXCEEDED",
                retryAfterMs: 2000,
                timeoutStage: "upstream_provider",
                source: "gateway",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            },
            { status },
          ),
      },
    });
    await assert.rejects(
      () => rt.listProviders(),
      (err) =>
        err instanceof AgentRuntimeError &&
        err.code === rtCode &&
        !String(err.message).includes(TOKEN),
    );
  }

  // Transport throw on capabilities maps to GATEWAY_UNAVAILABLE
  const transportRt = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: TOKEN,
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async () => {
        throw new Error(`socket failed ${TOKEN}`);
      },
    },
  });
  await assert.rejects(
    () => transportRt.listProviders(),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "GATEWAY_UNAVAILABLE" &&
      !String(err.message).includes(TOKEN),
  );

  // Input validation edge cases (payload-too-large, BigInt, response limit, verification disabled/limit, llm disabled/wrong provider, unused budgets/timeouts)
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

  // verification maxRequests > host limit + wrong llm provider in fixture/gateway + verification search path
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

  // executeAssembledSearch missing assembly throws CONFIGURATION_ERROR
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
