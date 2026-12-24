import assert from "node:assert/strict";
import test from "node:test";

test("MCP formatters directly exercise rare partial/scope/error/surrogate/zero-byte-budget branches", async () => {
  const {
    formatCapabilitiesText,
    formatListProvidersText,
    formatSearchResultText,
    formatValidateRequestText,
    formatToolErrorPayload,
  } = await import("../dist/format.js");
  const secrets = ["mcp-secret-token"];

  const compact = formatSearchResultText(
    {
      schemaVersion: 1,
      opportunities: Array.from({ length: 7 }, (_, i) => ({
        job: {
          id: `job-${i}`,
          title: `Frontend 🚀 Role ${i}`,
          company: i === 0 ? "Poros" : null,
          applicationUrl: null,
          sources: [
            { provider: "mock", url: `https://example.invalid/jobs/${i}` },
          ],
        },
        score: 0.9,
        matchStatus: "confirmed",
        temporalStatus: i === 0 ? "recent" : undefined,
      })),
      errors: [
        {
          provider: "mock",
          scope: "ats",
          code: "timeout",
          message: "slow mcp-secret-token",
        },
        { provider: "exa", code: "unauthorized", message: "denied" },
        { code: "unavailable", message: "llm down" },
      ],
      metadata: {
        status: "partial",
        executionId: "exec-1",
        projection: "compact",
        counts: {
          returned: 7,
          unique: 7,
          valid: 7,
          retrieved: 7,
          filteredOut: 0,
        },
        usage: { requests: 2, retries: 0, modelInvocations: 0 },
        providers: [
          {
            provider: "mock",
            status: "partial",
            stopReason: "budget",
            retrieved: 7,
            valid: 7,
            timeoutMs: 1000,
            timedOutAttempts: 1,
            strategy: "scoped",
            scopes: [
              { scope: "a", status: "complete", stopReason: "exhausted" },
              { scope: "b", status: "skipped", stopReason: "budget" },
              { scope: "c", status: "failed", stopReason: "timeout" },
            ],
            usage: { requests: 2, retries: 0 },
          },
        ],
        verification: {
          enabled: true,
          attempted: 1,
          verified: 1,
          deduplicatedUrls: 0,
          failed: 0,
          requests: 1,
        },
        resultLimit: {
          limited: true,
          maxResults: 7,
          returnedCount: 7,
          totalMatched: 10,
          omittedCount: 3,
        },
        responseLimit: {
          limited: true,
          maxResponseBytes: 4096,
          returnedCount: 7,
          originalCount: 10,
          omittedCount: 3,
        },
      },
    },
    4000,
    secrets,
    8000,
    { compactSummary: true },
  );
  assert.match(compact, /NOT complete/);
  assert.match(compact, /Verification:/);
  assert.match(compact, /mock\[ats\]/);
  assert.match(compact, /query-expansion/);
  assert.match(compact, /\(\+2 more in structuredContent\.\)/);
  assert.ok(!compact.includes("mcp-secret-token"));

  // Zero items due to response byte limit + tiny byte limit <= suffix bytes with emoji
  const omittedZero = formatSearchResultText(
    {
      schemaVersion: 1,
      opportunities: [],
      errors: [],
      metadata: {
        status: "complete",
        executionId: "exec-zero",
        counts: {
          returned: 0,
          unique: 3,
          valid: 3,
          retrieved: 3,
          filteredOut: 0,
        },
        usage: { requests: 1, retries: 0, modelInvocations: 0 },
        providers: [],
        responseLimit: {
          limited: true,
          maxResponseBytes: 2048,
          returnedCount: 0,
          originalCount: 3,
          omittedCount: 3,
        },
      },
    },
    4000,
    secrets,
    24,
  );
  assert.ok(omittedZero.length <= 24);

  const errPayload = JSON.parse(
    formatToolErrorPayload(
      "RATE_LIMIT_EXCEEDED",
      "hit mcp-secret-token",
      secrets,
      {
        retryable: true,
        retryAfterMs: 1500,
        details: {
          nested: ["mcp-secret-token", 42],
          msg: "token=mcp-secret-token",
        },
      },
    ),
  );
  assert.equal(errPayload.error.retryAfterMs, 1500);
  assert.ok(!JSON.stringify(errPayload).includes("mcp-secret-token"));

  const listEmpty = formatListProvidersText(
    {
      schemaVersion: 1,
      executionMode: "gateway",
      limits: {
        maxProviders: 3,
        maxPageSize: 10,
        maxRequestBudget: 4,
        maxTotalRequestBudget: 6,
        maxTimeoutMs: 5000,
      },
      summary: {
        selectableSearchProviders: [],
        requiresConfigProviders: [],
        unauthorizedProviders: [],
      },
      providers: [
        {
          id: "jobo",
          category: "job-search",
          fixture: false,
          status: "disabled",
          authorized: true,
          available: false,
          reasonCode: "disabled-in-environment",
          operations: [],
          reason: "missing key",
        },
      ],
    },
    4000,
    secrets,
  );
  assert.match(listEmpty, /\(none\)/);
  assert.match(listEmpty, /note=missing key/);

  const valMinimal = formatValidateRequestText(
    {
      schemaVersion: 1,
      valid: true,
      executionMode: "direct",
      validationScope: { local: true, gateway: false },
      issues: [
        { severity: "warning", scope: "local", code: "note", message: "ok" },
      ],
    },
    4000,
    secrets,
  );
  assert.match(valMinimal, /VALID/);

  const capsMinimal = formatCapabilitiesText(
    {
      schemaVersion: 1,
      porosVersion: "0.5.4",
      executionMode: "direct",
      availableExecutionModes: ["direct"],
      authentication: {
        required: false,
        scheme: "none",
        credentialSource: "none",
        oauthSupported: false,
        oauthExtensionBoundary: "Local direct mode.",
      },
      tools: [{ name: "poros_search" }],
      limits: {
        hostBounds: {
          maxProviders: 3,
          maxResults: 25,
          maxRequestBudget: 4,
          maxTotalRequestBudget: 6,
          maxTimeoutMs: 5000,
          maxDeadlineMs: 15000,
        },
      },
    },
    4000,
    secrets,
  );
  assert.match(capsMinimal, /Local direct mode/);
});
