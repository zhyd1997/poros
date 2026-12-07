import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntimeError,
  createAgentRuntime,
  fitSearchResultToByteLimit,
  searchResultSchema,
  utf8ByteLength,
} from "../dist/index.js";

function makeOpportunity(index, overrides = {}) {
  const retrievedAt = "2026-12-06T00:00:00Z";
  return {
    job: {
      title: `Senior Engineer #${index}`,
      language: "en",
      company: `Company ${index}`,
      excerpt: `Role description for opportunity ${index}`,
      locations: ["Remote"],
      remoteEligible: true,
      geoRestrictions: null,
      employmentTypes: ["full-time"],
      salary: null,
      requiredSkills: ["TypeScript", "Node.js"],
      publishedAt: "2026-12-05T12:00:00Z",
      updatedAt: null,
      applicationUrl: `https://jobs.example.com/role/${index}`,
      visaSponsorship: null,
      timezones: ["UTC+0"],
      workingHourOverlap: null,
      seniority: "senior",
      fieldStates: {
        remoteEligible: "confirmed",
        visaSponsorship: "unknown",
      },
      sources: [
        {
          provider: "mock",
          url: `https://jobs.example.com/role/${index}`,
          postingId: `post-${index}`,
          retrievedAt,
          evidence: [
            {
              field: "remoteEligible",
              excerpt: `Evidence for opportunity ${index}`,
              status: "confirmed",
            },
          ],
        },
      ],
      ...overrides.job,
    },
    score: Number((1 - index * 0.05).toFixed(4)),
    matchStatus: overrides.matchStatus ?? "confirmed",
    ...(overrides.uncertainFields
      ? { uncertainFields: overrides.uncertainFields }
      : {}),
    contributions: [{ criterion: "queryRelevance", score: 0.9, weight: 0.35 }],
  };
}

function makeSearchResult(opportunities, overrides = {}) {
  return {
    schemaVersion: 1,
    opportunities,
    metadata: {
      executionId: "exec-budget-test",
      status: overrides.status ?? "complete",
      providers: overrides.providers ?? [
        {
          provider: "mock",
          status: overrides.status === "failed" ? "failed" : "complete",
          latencyMs: 12,
          attempts: 1,
          retrieved: opportunities.length,
          valid: opportunities.length,
          stopReason: overrides.status === "failed" ? "error" : "exhausted",
          usage: {
            requests: 1,
            retries: 0,
            modelInvocations: 0,
            inputTokens: null,
            outputTokens: null,
            reportedCost: { amount: 0.01, currency: "USD" },
            estimatedCost: null,
          },
        },
      ],
      counts: {
        retrieved: opportunities.length,
        valid: opportunities.length,
        unique: opportunities.length,
        filteredOut: 0,
        returned: opportunities.length,
      },
      usage: {
        requests: 1,
        retries: 0,
        modelInvocations: 0,
        inputTokens: null,
        outputTokens: null,
        reportedCost: { amount: 0.01, currency: "USD" },
        estimatedCost: null,
      },
      ...overrides.metadata,
    },
    errors: overrides.errors ?? [],
  };
}

test("fitSearchResultToByteLimit returns exact-fit results unchanged without additive responseLimit", () => {
  const result = makeSearchResult([makeOpportunity(1), makeOpportunity(2)]);
  const exactBytes = utf8ByteLength(JSON.stringify(result));

  const fitted = fitSearchResultToByteLimit(result, {
    maxResponseBytes: exactBytes,
  });

  assert.strictEqual(fitted, result);
  assert.equal(fitted.metadata.responseLimit, undefined);
  assert.equal(fitted.metadata.counts.returned, 2);
  assert.equal(searchResultSchema.safeParse(fitted).success, true);
});

test("fitSearchResultToByteLimit deterministically preserves highest-ranked complete opportunities, provenance, diagnostics, and usage", () => {
  const items = Array.from({ length: 8 }, (_, i) =>
    makeOpportunity(i + 1, {
      matchStatus: i % 2 === 1 ? "uncertain" : "confirmed",
      uncertainFields: i % 2 === 1 ? ["visaSponsorship"] : undefined,
    }),
  );
  const full = makeSearchResult(items, { status: "partial" });
  const twoItemSize = utf8ByteLength(
    JSON.stringify({
      ...full,
      opportunities: items.slice(0, 3),
      metadata: {
        ...full.metadata,
        counts: { ...full.metadata.counts, returned: 3 },
        responseLimit: {
          limited: true,
          reason: "response-byte-limit",
          maxResponseBytes: 9999,
          originalCount: 8,
          returnedCount: 3,
          omittedCount: 5,
        },
      },
    }),
  );

  const fittedA = fitSearchResultToByteLimit(full, {
    maxResponseBytes: twoItemSize,
  });
  const fittedB = fitSearchResultToByteLimit(full, {
    maxResponseBytes: twoItemSize,
  });

  // Deterministic across equivalent runs
  assert.deepEqual(fittedA, fittedB);
  assert.equal(searchResultSchema.safeParse(fittedA).success, true);
  assert.ok(utf8ByteLength(JSON.stringify(fittedA)) <= twoItemSize);

  // Preserves exact ranking order and complete objects (including provenance & uncertainty)
  assert.equal(fittedA.opportunities.length, 3);
  assert.deepEqual(fittedA.opportunities, items.slice(0, 3));
  assert.equal(fittedA.opportunities[1]?.matchStatus, "uncertain");
  assert.deepEqual(fittedA.opportunities[1]?.uncertainFields, [
    "visaSponsorship",
  ]);
  assert.deepEqual(
    fittedA.opportunities[0]?.job.sources,
    items[0]?.job.sources,
  );

  // Preserves provider status separately from responseLimit
  assert.equal(fittedA.metadata.status, "partial");
  assert.equal(fittedA.metadata.counts.returned, 3);
  assert.deepEqual(fittedA.metadata.usage, full.metadata.usage);
  assert.deepEqual(fittedA.metadata.responseLimit, {
    limited: true,
    reason: "response-byte-limit",
    maxResponseBytes: twoItemSize,
    originalCount: 8,
    returnedCount: 3,
    omittedCount: 5,
  });
});

test("fitSearchResultToByteLimit handles large rank-1 opportunity, multibyte Chinese text, and large evidence collections", () => {
  // Multibyte CJK characters (3 bytes each in UTF-8 vs 1 JS char)
  const chineseText = "远程前端架构师岗位需求说明".repeat(80);
  const largeEvidence = Array.from({ length: 40 }, (_, i) => ({
    field: "requiredSkills",
    excerpt: `中文证据片段-${i}-${"全栈开发".repeat(12)}`,
    status: "confirmed",
  }));
  const hugeFirst = makeOpportunity(1, {
    job: {
      title: "高级远程后端工程师",
      excerpt: chineseText,
      sources: [
        {
          provider: "mock",
          url: "https://jobs.example.com/zh/1",
          postingId: "zh-1",
          retrievedAt: "2026-12-06T00:00:00Z",
          evidence: largeEvidence,
        },
      ],
    },
  });
  const smallSecond = makeOpportunity(2, {
    job: { title: "前端工程师", excerpt: "短描述" },
  });
  const result = makeSearchResult([hugeFirst, smallSecond]);

  const zeroWithMetaBytes = utf8ByteLength(
    JSON.stringify({
      ...result,
      opportunities: [],
      metadata: {
        ...result.metadata,
        counts: { ...result.metadata.counts, returned: 0 },
        responseLimit: {
          limited: true,
          reason: "response-byte-limit",
          maxResponseBytes: 4096,
          originalCount: 2,
          returnedCount: 0,
          omittedCount: 2,
        },
      },
    }),
  );

  const ceiling = zeroWithMetaBytes + 200; // Smaller than rank-1 opportunity alone, larger than 0-item envelope
  const fitted = fitSearchResultToByteLimit(result, {
    maxResponseBytes: ceiling,
  });

  assert.ok(utf8ByteLength(JSON.stringify(fitted)) <= ceiling);
  assert.equal(fitted.opportunities.length, 0);
  assert.equal(fitted.metadata.status, "complete");
  assert.equal(fitted.metadata.usage.requests, 1);
  assert.deepEqual(fitted.metadata.responseLimit, {
    limited: true,
    reason: "response-byte-limit",
    maxResponseBytes: ceiling,
    originalCount: 2,
    returnedCount: 0,
    omittedCount: 2,
  });
});

test("fitSearchResultToByteLimit handles zero-result, partial, failed searches, and un-fittable large error/diagnostic collections", () => {
  // Zero-result search fits cleanly without responseLimit
  const zeroResult = makeSearchResult([]);
  assert.strictEqual(
    fitSearchResultToByteLimit(zeroResult, { maxResponseBytes: 4096 }),
    zeroResult,
  );

  // Failed search with large errors exceeding tight ceiling throws bounded structured RESPONSE_TOO_LARGE preserving usage
  const secret = "pgw_secret_must_never_leak_99999";
  const failedWithLargeErrors = makeSearchResult([], {
    status: "failed",
    errors: Array.from({ length: 60 }, (_, i) => ({
      provider: "mock",
      code: "unavailable",
      message: `Upstream failure detail ${i}: ${"x".repeat(120)}`,
      retryable: true,
    })),
  });

  assert.throws(
    () =>
      fitSearchResultToByteLimit(failedWithLargeErrors, {
        maxResponseBytes: 1024,
        secrets: [secret],
      }),
    (err) => {
      assert.ok(err instanceof AgentRuntimeError);
      assert.equal(err.code, "RESPONSE_TOO_LARGE");
      assert.ok(err.details);
      assert.equal(err.details.executionId, "exec-budget-test");
      assert.equal(err.details.status, "failed");
      assert.equal(err.details.usage.requests, 1);
      assert.equal(err.details.errorCount, 60);
      assert.ok(
        err.message.includes("do not automatically rerun"),
        "Error message must advise against automatic paid reruns",
      );
      return true;
    },
  );
});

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
