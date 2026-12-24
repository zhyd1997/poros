import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntimeError,
  fitSearchResultToByteLimit,
  searchResultSchema,
  utf8ByteLength,
} from "../dist/index.js";
import {
  makeOpportunity,
  makeSearchResult,
} from "./response-budget-helpers.mjs";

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
