import assert from "node:assert/strict";
import test from "node:test";
import { attachSearchableContent, jobOpportunitySchema } from "@workspace/core";
import {
  GATEWAY_API_VERSION,
  GATEWAY_ERROR_CODES,
  buildGatewayOpenApiDocument,
  capabilitiesResponseSchema,
  containsAnySecret,
  gatewayErrorEnvelopeSchema,
  gatewayErrorHttpStatus,
  gatewayExecuteRequestSchema,
  gatewayExecuteResponseSchema,
  healthResponseSchema,
  mapGatewayErrorToSearchError,
  redactSecretText,
  sanitizeOpportunitiesForGateway,
} from "../dist/index.js";

function makeJob(overrides = {}) {
  return jobOpportunitySchema.parse({
    title: "Staff TypeScript Engineer",
    company: "Poros Labs",
    excerpt: "Build distributed search systems.",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-01-02T00:00:00Z",
    applicationUrl: "https://example.invalid/jobs/1",
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    sources: [
      {
        provider: "exa",
        url: "https://example.invalid/jobs/1",
        postingId: "1",
        retrievedAt: "2026-01-02T00:00:00Z",
        evidence: [],
      },
    ],
    ...overrides,
  });
}

test("gatewayExecuteRequestSchema validates search and expand operations and rejects arbitrary URLs/headers/credentials", () => {
  const validSearch = gatewayExecuteRequestSchema.safeParse({
    operation: "search",
    input: {
      query: { text: "React developer", filters: { remote: true } },
      limit: 20,
      unit: { id: "unit-0", group: "ats" },
      options: { scopeStrategy: "per-scope" },
    },
  });
  assert.equal(validSearch.success, true);
  assert.equal(validSearch.data.input.cursor, null);

  const validExpand = gatewayExecuteRequestSchema.safeParse({
    operation: "expand",
    input: { query: "Frontend Engineer", model: "gpt-4o-mini" },
  });
  assert.equal(validExpand.success, true);

  for (const forbidden of [
    { url: "https://attacker.invalid" },
    { baseUrl: "https://attacker.invalid" },
    { headers: { Authorization: "Bearer stolen" } },
    { apiKey: "secret-1234" },
    { credentialBinding: "SECRET_EXA_API_KEY" },
    { credentialEnvVar: "EXA_API_KEY" },
    { nested: { baseUrl: "https://attacker.invalid" } },
    { list: [{ apiKey: "secret-nested" }] },
    { nested: { headers: { "x-api-key": "stolen" } } },
    JSON.parse('{"__proto__":{"polluted":true}}'),
    { constructor: { prototype: {} } },
  ]) {
    const rejected = gatewayExecuteRequestSchema.safeParse({
      operation: "search",
      input: {
        query: { text: "React" },
        options: forbidden,
      },
    });
    assert.equal(
      rejected.success,
      false,
      "Expected forbidden option to be rejected: " + JSON.stringify(forbidden),
    );
  }

  // Deeply nested option structures are rejected
  assert.equal(
    gatewayExecuteRequestSchema.safeParse({
      operation: "search",
      input: {
        query: { text: "React" },
        options: { a: { b: { c: { d: { e: "too-deep" } } } } },
      },
    }).success,
    false,
  );

  // Strict top-level and unit schemas reject arbitrary extra fields
  assert.equal(
    gatewayExecuteRequestSchema.safeParse({
      operation: "search",
      upstreamUrl: "https://attacker.invalid",
      input: { query: { text: "React" } },
    }).success,
    false,
  );
  assert.equal(
    gatewayExecuteRequestSchema.safeParse({
      operation: "search",
      input: {
        query: { text: "React" },
        unit: { id: "u1", metadata: { arbitrary: true } },
      },
    }).success,
    false,
  );
});

test("error codes map cleanly to HTTP statuses and preserve Core SearchError semantics and metadata", () => {
  for (const code of GATEWAY_ERROR_CODES) {
    const status = gatewayErrorHttpStatus(code);
    assert.ok(status >= 400 && status < 600);
    const envelope = gatewayErrorEnvelopeSchema.parse({
      requestId: "req-123",
      error: {
        code,
        message: "Normalized failure",
        retryable:
          code === "RATE_LIMIT_EXCEEDED" || code === "UPSTREAM_RATE_LIMITED",
        ...(code === "RATE_LIMIT_EXCEEDED" || code === "UPSTREAM_RATE_LIMITED"
          ? { retryAfterMs: 10000 }
          : {}),
        source: "upstream",
        provider: "exa",
        scope: "ats",
        usage: { upstreamDispatched: true, requests: 1, retries: 0 },
      },
    });
    const mapped = mapGatewayErrorToSearchError("exa", envelope.error);
    assert.equal(mapped.provider, "exa");
    assert.equal(mapped.scope, "ats");
    assert.ok(mapped.code);
  }

  assert.deepEqual(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_RATE_LIMITED",
      message: "Upstream rate limit",
      retryable: true,
      retryAfterMs: 5000,
      scope: "ats",
    }),
    {
      provider: "exa",
      scope: "ats",
      code: "rate-limited",
      message: "Provider rate-limited",
      retryable: true,
      retryAfterMs: 5000,
    },
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_CREDIT_EXHAUSTED",
      message: "Credits exhausted",
      retryable: true, // forced false for credit exhaustion
    }).retryable,
    false,
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_CREDIT_EXHAUSTED",
      message: "Credits exhausted",
      retryable: false,
    }).code,
    "rate-limited",
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_INVALID_RESPONSE",
      message: "Invalid JSON",
      retryable: false,
    }).code,
    "invalid-response",
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_INVALID_REQUEST",
      message: "Bad upstream params",
      retryable: false,
    }).code,
    "invalid-request",
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "REQUEST_CANCELLED",
      message: "Cancelled",
      retryable: false,
    }).code,
    "cancelled",
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_UNAVAILABLE",
      message: "Upstream 503",
      retryable: true,
    }).code,
    "unavailable",
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "UPSTREAM_UNAVAILABLE",
      message: "Upstream 501",
      retryable: false,
    }).retryable,
    false,
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "QUOTA_EXCEEDED",
      message: "Daily quota exceeded",
      retryable: false,
      retryAfterMs: 3600000,
    }).code,
    "rate-limited",
  );
  assert.equal(
    mapGatewayErrorToSearchError("exa", {
      code: "PROVIDER_TIMEOUT",
      message: "Upstream timed out",
      retryable: true,
    }).code,
    "timeout",
  );
});

test("sanitizeOpportunitiesForGateway redacts secrets and sanitizes/bounds searchableContent", () => {
  const secret = "sk-test-super-secret-value";
  const cleanJob = makeJob();
  attachSearchableContent(
    cleanJob,
    "Full job\x00description\x1b[31m mentioning GraphQL.",
  );

  const leakedInTitle = makeJob({ title: "Engineer " + secret });
  const leakedInSearchable = makeJob({ title: "Backend Engineer" });
  attachSearchableContent(
    leakedInSearchable,
    "Hidden description containing " + secret,
  );

  const sanitized = sanitizeOpportunitiesForGateway(
    [cleanJob, leakedInTitle, leakedInSearchable],
    [secret],
  );
  assert.equal(sanitized.opportunities.length, 1);
  assert.equal(sanitized.redactedCount, 2);
  assert.equal(
    sanitized.searchableContents["0"],
    "Full job description [31m mentioning GraphQL.",
  );
  assert.equal(containsAnySecret(sanitized.opportunities, [secret]), false);
  assert.equal(
    redactSecretText("Bearer " + secret + " leaked", [secret]),
    "Bearer [REDACTED] leaked",
  );
});

test("OpenAPI 3.1 document is generated from single-source-of-truth schemas", () => {
  const doc = buildGatewayOpenApiDocument();
  assert.equal(doc.openapi, "3.1.0");
  assert.equal(doc.info.version, GATEWAY_API_VERSION);
  assert.ok(doc.paths["/health"]);
  assert.ok(doc.paths["/v1/capabilities"]);
  assert.ok(doc.paths["/v1/providers/{providerId}/execute"]);
  assert.ok(doc.components.schemas.GatewayExecuteRequest);
  assert.ok(doc.components.schemas.GatewayExecuteResponse);
  assert.ok(doc.components.schemas.GatewayErrorEnvelope);
  assert.ok(doc.components.securitySchemes.bearerAuth);

  // Health and capabilities schemas parse canonical payloads
  assert.equal(
    healthResponseSchema.parse({ status: "ok", apiVersion: "v1" }).status,
    "ok",
  );
  assert.equal(
    capabilitiesResponseSchema.parse({
      apiVersion: "v1",
      principalId: "agent-1",
      providers: [
        {
          id: "exa",
          category: "web-search",
          operations: ["search"],
          capabilities: { pagination: false, filters: [] },
          available: true,
          requiresConfig: false,
          fixture: false,
          quotaUnits: { search: 1 },
        },
      ],
      limits: {
        maxRequestBodyBytes: 65536,
        maxResponseBodyBytes: 2097152,
        maxPageSize: 50,
        maxTimeoutMs: 10000,
      },
    }).providers.length,
    1,
  );

  const validResponse = gatewayExecuteResponseSchema.safeParse({
    requestId: "req-1",
    provider: "exa",
    operation: "search",
    data: {
      opportunities: [makeJob()],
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
    metadata: { durationMs: 42, quotaUnits: 1 },
  });
  assert.equal(validResponse.success, true);
});
