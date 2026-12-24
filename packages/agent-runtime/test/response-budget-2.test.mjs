import assert from "node:assert/strict";
import test from "node:test";
import {
  createAgentRuntime,
  searchResultSchema,
  utf8ByteLength,
} from "../dist/index.js";

test("AgentRuntime.search fits oversized gateway results with MCP envelope overhead and issues ZERO extra upstream requests", async () => {
  let executeCalls = 0;
  const opportunities = Array.from({ length: 12 }, (_, i) => ({
    title: `远程全栈工程师 ${i + 1}`,
    language: "zh",
    company: `合成科技 ${i + 1}`,
    excerpt: "负责分布式系统与前端架构设计。".repeat(20),
    locations: ["Remote"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript", "React", "Go"],
    publishedAt: "2026-12-05T12:00:00Z",
    updatedAt: null,
    applicationUrl: `https://jobs.example.com/gw/${i + 1}`,
    visaSponsorship: null,
    timezones: ["UTC+8"],
    workingHourOverlap: null,
    seniority: "senior",
    fieldStates: { remoteEligible: "confirmed" },
    sources: [
      {
        provider: "mock",
        url: `https://jobs.example.com/gw/${i + 1}`,
        postingId: `gw-${i + 1}`,
        retrievedAt: "2026-12-06T00:00:00Z",
        evidence: [
          {
            field: "remoteEligible",
            excerpt: "支持全远程办公",
            status: "confirmed",
          },
        ],
      },
    ],
  }));

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_budget_test_token_1234567890",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    hostBounds: {
      maxResponseBytes: 6144,
    },
    gatewayDeps: {
      fetch: async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/providers/mock/execute") {
          executeCalls++;
          return new Response(
            JSON.stringify({
              requestId: "gw-fit-1",
              provider: "mock",
              operation: "search",
              data: {
                opportunities,
                nextCursor: null,
                errors: [],
                usage: {
                  requests: 1,
                  retries: 0,
                  modelInvocations: 0,
                  inputTokens: null,
                  outputTokens: null,
                  reportedCost: { amount: 0.02, currency: "USD" },
                  estimatedCost: null,
                },
              },
              metadata: { durationMs: 10, quotaUnits: 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  const envelopeOverhead = 1024;
  const measureResponseBytes = (candidate) =>
    utf8ByteLength(JSON.stringify(candidate)) + envelopeOverhead;

  const result = await runtime.search(
    { query: "远程全栈工程师", providers: ["mock"] },
    { measureResponseBytes },
  );

  // Exactly 1 upstream Gateway request — ZERO reruns during result fitting!
  assert.equal(executeCalls, 1);
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.metadata.usage.requests, 1);
  assert.deepEqual(result.metadata.usage.reportedCost, {
    amount: 0.02,
    currency: "USD",
  });
  assert.ok(result.opportunities.length > 0);
  assert.ok(result.opportunities.length < 12);
  assert.equal(result.metadata.responseLimit?.limited, true);
  assert.equal(result.metadata.responseLimit?.originalCount, 12);
  assert.equal(
    result.metadata.responseLimit?.returnedCount,
    result.opportunities.length,
  );
  assert.equal(
    result.metadata.responseLimit?.omittedCount,
    12 - result.opportunities.length,
  );
  assert.ok(measureResponseBytes(result) <= 6144);
  assert.equal(searchResultSchema.safeParse(result).success, true);
});
