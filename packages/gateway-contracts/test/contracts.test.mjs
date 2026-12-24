import assert from "node:assert/strict";
import test from "node:test";
import { attachSearchableContent } from "@workspace/core";
import {
  GATEWAY_ERROR_CODES,
  containsAnySecret,
  gatewayErrorEnvelopeSchema,
  gatewayErrorHttpStatus,
  gatewayExecuteRequestSchema,
  mapGatewayErrorToSearchError,
  redactSecretText,
  sanitizeOpportunitiesForGateway,
} from "../dist/index.js";
import { makeJob } from "./contracts-helpers.mjs";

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
