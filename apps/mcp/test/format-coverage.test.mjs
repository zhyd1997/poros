import assert from "node:assert/strict";
import test from "node:test";
import {
  formatCapabilitiesText,
  formatListProvidersText,
  formatSearchResultText,
  formatValidateRequestText,
} from "../dist/format.js";

const secrets = ["mcp-secret-token"];

test("MCP text formatters cover compact, full, validation, and provider summaries", () => {
  const compact = formatSearchResultText(
    {
      schemaVersion: 1,
      opportunities: [
        {
          job: {
            id: "job-1",
            title: "Frontend Engineer",
            company: "Poros",
            applicationUrl: "https://example.invalid/jobs/1",
            sources: [
              { provider: "mock", url: "https://example.invalid/jobs/1" },
            ],
          },
          score: 0.91,
          matchStatus: "confirmed",
          temporalStatus: "recent",
        },
      ],
      errors: [{ code: "timeout", message: "slow mcp-secret-token" }],
      metadata: {
        status: "partial",
        executionId: "exec-1",
        projection: "compact",
        counts: {
          returned: 1,
          unique: 1,
          valid: 1,
          retrieved: 2,
          filteredOut: 1,
        },
        usage: { requests: 2, retries: 0, modelInvocations: 0 },
        providers: [
          {
            provider: "mock",
            status: "partial",
            stopReason: "budget",
            retrieved: 2,
            valid: 1,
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
          maxResults: 1,
          returnedCount: 1,
          totalMatched: 3,
          omittedCount: 2,
        },
        responseLimit: {
          limited: true,
          maxResponseBytes: 4096,
          returnedCount: 1,
          originalCount: 3,
          omittedCount: 2,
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
  assert.ok(!compact.includes("mcp-secret-token"));

  const fullJobs = Array.from({ length: 26 }, (_, i) => ({
    job: {
      title: `Role ${i}`,
      company: "Poros",
      locations: ["Remote", "US", "EU", "APAC"],
      listingAvailability: "open",
      remoteEligible: true,
      geoRestrictions: ["US"],
      applicationUrl: `https://example.invalid/jobs/${i}`,
      sources: [{ provider: "mock", url: `https://example.invalid/jobs/${i}` }],
    },
    score: 0.5,
    matchStatus: "uncertain",
    temporalStatus: "unknown",
    uncertainFields: ["remote"],
  }));
  const full = formatSearchResultText(
    {
      schemaVersion: 1,
      opportunities: fullJobs,
      errors: [],
      metadata: {
        status: "complete",
        executionId: "exec-2",
        counts: {
          returned: 26,
          unique: 26,
          valid: 26,
          retrieved: 26,
          filteredOut: 0,
        },
        usage: { requests: 1, retries: 0, modelInvocations: 0 },
        providers: [
          {
            provider: "mock",
            status: "complete",
            stopReason: "exhausted",
            retrieved: 26,
            valid: 26,
            configuredScopes: ["fixture"],
            plannedUnits: 2,
            executedUnits: 2,
            usage: { requests: 1, retries: 0 },
          },
        ],
      },
    },
    200,
    secrets,
    180,
  );
  assert.match(full, /abridged/);

  const providers = formatListProvidersText(
    {
      schemaVersion: 1,
      executionMode: "gateway",
      principalId: "agent-alpha",
      limits: {
        maxProviders: 3,
        maxPageSize: 10,
        maxRequestBudget: 4,
        maxTotalRequestBudget: 6,
        maxTimeoutMs: 5000,
        providerMaxTimeoutMs: { mock: 2000 },
      },
      summary: {
        selectableSearchProviders: [],
        requiresConfigProviders: ["greenhouse"],
        unauthorizedProviders: ["exa"],
      },
      providers: [
        {
          id: "greenhouse",
          category: "ats",
          fixture: false,
          status: "requires-config",
          authorized: true,
          available: true,
          reasonCode: "missing-config",
          maxTimeoutMs: 4000,
          operations: ["search"],
          allowedModels: ["gpt-4o-mini"],
          reason: "boards required",
        },
      ],
    },
    4000,
    secrets,
  );
  assert.match(providers, /Requires per-request config/);
  assert.match(providers, /Unauthorized/);

  const validation = formatValidateRequestText(
    {
      schemaVersion: 1,
      valid: false,
      executionMode: "gateway",
      validationScope: {
        local: true,
        gateway: false,
        gatewaySkippedReason: "capabilities unavailable",
      },
      planSummary: {
        totalPlannedUnits: 2,
        totalBudgetSufficient: false,
        providers: [
          {
            id: "exa",
            plannedUnits: 2,
            effectiveBudget: 1,
            budgetSufficient: false,
            strategy: "scoped",
            configuredScopes: ["web"],
            upstreamFilters: ["remote"],
            withheldForRecallFilters: ["salary"],
            localOnlyFilters: ["visa"],
          },
        ],
      },
      effectiveLimits: {
        providerTimeouts: { exa: 2000 },
        projection: "compact",
        maxResponseBytes: 4096,
      },
      issues: [
        {
          severity: "error",
          scope: "local",
          code: "limit-exceeded",
          path: "execution.maxResults",
          message: "too large mcp-secret-token",
        },
      ],
    },
    4000,
    secrets,
  );
  assert.match(validation, /INVALID/);
  assert.match(validation, /Gateway validation note/);
  assert.ok(!validation.includes("mcp-secret-token"));

  const caps = formatCapabilitiesText(
    {
      schemaVersion: 1,
      porosVersion: "0.5.2",
      executionMode: "fixture",
      availableExecutionModes: ["fixture"],
      responseProjections: ["compact", "standard"],
      recommendedResponseByteBudgets: [8192],
      authentication: {
        required: false,
        scheme: "none",
        credentialSource: "none",
        oauthSupported: false,
        oauthExtensionBoundary: "OAuth is terminated by the remote worker.",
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
          providerMaxTimeoutMs: { mock: 1000 },
        },
      },
    },
    2000,
    secrets,
  );
  assert.match(caps, /poros_search|fixture|0.5.2/);
});
