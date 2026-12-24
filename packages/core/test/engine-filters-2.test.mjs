import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run, manualClock } from "./engine-helpers.mjs";

test("temporal interval filtering handles 24h/48h boundaries, date-only overlap, relative dates, timezone offsets, and never substitutes updatedAt", async () => {
  // Reference time: 2026-06-02T12:00:00Z
  const time = {
    ...manualClock(),
    now: () => Date.parse("2026-06-02T12:00:00Z"),
  };
  const exactWithin24h = job("a", "exact-tz", {
    // 2026-06-01T14:00:00-04:00 === 2026-06-01T18:00:00Z (18h ago)
    publishedAt: "2026-06-01T14:00:00-04:00",
  });
  const dateOnlyBoundary48h = job("a", "date-only-overlap", {
    // Date-only 2026-05-31 covers [2026-05-31T00:00:00Z .. 2026-05-31T23:59:59.999Z],
    // which overlaps 48h cutoff (2026-05-31T12:00:00Z) without proving inclusion!
    publishedAt: "2026-05-31T00:00:00Z",
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-05-31T00:00:00Z",
      latest: "2026-05-31T23:59:59.999Z",
      originalText: "2026-05-31",
    },
  });
  const relativeWithin24h = job("a", "relative-14h", {
    publishedAt: null,
    sources: [
      {
        provider: "a",
        postingId: "relative-14h",
        url: "https://example.org/jobs/relative-14h",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          {
            field: "relative_posted_at",
            excerpt: "14 hours ago",
            status: "inferred",
          },
        ],
      },
    ],
  });
  const updatedOnlyNoPublished = job("a", "updated-only", {
    publishedAt: null,
    updatedAt: "2026-06-02T11:00:00Z",
  });
  const conflictingPublished = job("a", "conflicting-date", {
    publishedAt: null,
    fieldStates: { publishedAt: "conflicting" },
  });

  const engine = setup(
    {
      a: () =>
        page([
          exactWithin24h,
          dateOnlyBoundary48h,
          relativeWithin24h,
          updatedOnlyNoPublished,
          conflictingPublished,
        ]),
    },
    time,
  );

  // Strict --since 48h (publishedFrom = 2026-05-31T12:00:00Z):
  // exact-tz (confirmed) and relative-14h (inferred-match) pass;
  // date-only-overlap (boundary uncertain), updated-only (unknown), conflicting-date fail.
  const strict48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "strict" },
  );
  assert.deepEqual(
    strict48h.opportunities.map((o) => [
      o.job.sources[0].postingId,
      o.matchStatus,
    ]),
    [
      ["exact-tz", "confirmed"],
      ["relative-14h", "uncertain"],
    ],
  );

  // Confirmed-only --since 48h accepts ONLY exact-tz!
  const confirmed48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "confirmed-only" },
  );
  assert.deepEqual(
    confirmed48h.opportunities.map((o) => o.job.sources[0].postingId),
    ["exact-tz"],
  );

  // Include --since 48h retains date-only-overlap, updated-only, and conflicting-date as uncertain!
  const inclusive48h = await run(
    engine,
    ["a"],
    {},
    { publishedFrom: "2026-05-31T12:00:00Z", unknownPolicy: "include" },
  );
  assert.equal(inclusive48h.opportunities.length, 5);
  const overlapEntry = inclusive48h.opportunities.find(
    (o) => o.job.sources[0].postingId === "date-only-overlap",
  );
  assert.equal(overlapEntry.matchStatus, "uncertain");
  assert.deepEqual(overlapEntry.uncertainFields, ["publishedAt"]);
});

test("keyword filtering uses technical boundaries and internal searchable content without false positives", async () => {
  const { attachSearchableContent } = await import("@workspace/core");
  const realGo = job("a", "go-role", {
    title: "Backend Engineer",
    excerpt: "Short summary only.",
    requiredSkills: null,
  });
  attachSearchableContent(
    realGo,
    "Short summary only. " + "x ".repeat(1200) + "Core stack: Golang and C++.",
  );
  const falseGo = job("a", "google-role", {
    title: "Google Cloud Operations",
    excerpt: "Going forward we use JavaScript and CSS.",
    requiredSkills: null,
  });

  const engine = setup({ a: () => page([realGo, falseGo]) });
  const res = await run(
    engine,
    ["a"],
    {},
    { includeKeywords: ["Go", "C++"], excludeKeywords: ["Java"] },
  );
  assert.deepEqual(
    res.opportunities.map((o) => o.job.sources[0].postingId),
    ["go-role"],
  );
  // Raw internal searchable text must never leak into serialized JSON output.
  assert.ok(!JSON.stringify(res).includes("Core stack: Golang"));
});
