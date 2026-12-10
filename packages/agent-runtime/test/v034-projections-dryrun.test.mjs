import assert from "node:assert/strict";
import test from "node:test";
import {
  POROS_VERSION,
  computeOpportunityId,
  createAgentRuntime,
  projectSearchResult,
  validateRequestResultSchema,
} from "../dist/index.js";

function rankedJob(overrides = {}) {
  const job = {
    title: "Staff Engineer",
    language: "en",
    company: "Acme",
    excerpt: "Long excerpt ".repeat(20),
    locations: ["Remote"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: null,
    listingAvailability: "unknown",
    applicationUrl: "https://boards.greenhouse.io/acme/jobs/99",
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: "senior",
    sources: [
      {
        provider: "greenhouse",
        url: "https://boards.greenhouse.io/acme/jobs/99",
        postingId: "99",
        retrievedAt: "2026-12-07T00:00:00.000Z",
        evidence: [
          {
            field: "title",
            excerpt: "Staff Engineer evidence",
            status: "confirmed",
          },
        ],
      },
    ],
    ...overrides,
  };
  return {
    job,
    score: 0.9,
    matchStatus: "confirmed",
    contributions: [],
  };
}

test("v0.3.4 standard and full projections attach stable job.id", () => {
  const base = {
    schemaVersion: 1,
    opportunities: [rankedJob()],
    metadata: {
      executionId: "exec-1",
      status: "complete",
      providers: [],
      counts: {
        requested: 1,
        retrieved: 1,
        valid: 1,
        returned: 1,
      },
      usage: { requests: 1, retries: 0 },
    },
    errors: [],
  };

  const expectedId = computeOpportunityId(base.opportunities[0].job);
  const standard = projectSearchResult(base, "standard");
  const full = projectSearchResult(base, "full");
  const omitted = projectSearchResult(base);

  assert.equal(standard.opportunities[0].job.id, expectedId);
  assert.equal(full.opportunities[0].job.id, expectedId);
  // Omitted projection remains unmodified for backward compatibility.
  assert.equal(omitted.opportunities[0].job.id, undefined);
});

test("v0.3.4 validateRequest dry-run reports projection, deadline, and gateway compatibility without dispatch", async () => {
  let fetchCalls = 0;
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "test-token-12345678",
        timeoutMs: 8_000,
        maxResponseBytes: 64_000,
      },
    },
    availableExecutionModes: ["gateway"],
    gatewayDeps: {
      fetch: async () => {
        fetchCalls++;
        return new Response(
          JSON.stringify({
            apiVersion: "v1",
            principalId: "agent-1",
            providers: [
              {
                id: "mock",
                category: "fixture",
                operations: ["search"],
                available: true,
                requiresConfig: false,
                fixture: true,
                quotaUnits: { search: 1 },
              },
            ],
            limits: {
              maxRequestBodyBytes: 65_536,
              maxResponseBodyBytes: 2_097_152,
              maxPageSize: 50,
              maxTimeoutMs: 10_000,
            },
            contractVersion: "1.1.0",
            appVersion: "0.3.4",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  });

  const validated = await runtime.validateRequest({
    query: "Frontend",
    providers: ["mock"],
    response: { projection: "compact", maxResponseBytes: 16_384 },
    execution: { requestBudget: 2, deadlineMs: 20_000 },
  });

  const parsed = validateRequestResultSchema.parse(validated);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.effectiveLimits.projection, "compact");
  assert.equal(parsed.effectiveLimits.maxResponseBytes, 16_384);
  assert.equal(parsed.effectiveLimits.deadlineMs, 20_000);
  assert.ok(parsed.gatewayCompatibility);
  assert.equal(parsed.gatewayCompatibility.compatible, true);
  assert.equal(parsed.gatewayCompatibility.serverContractVersion, "1.1.0");
  assert.equal(fetchCalls, 1, "validate should only call capabilities once");
  assert.equal(typeof POROS_VERSION, "string");
});
