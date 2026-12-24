import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run, manualClock } from "./engine-helpers.mjs";

test("cross-provider temporal merging detects conflicting publication windows, reconciles date-only with exact timestamps, and preserves explicit unknown state", async () => {
  const time = {
    ...manualClock(),
    now: () => Date.parse("2026-06-02T12:00:00Z"),
  };
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/9901";

  // 1. Disjoint publishedWindow observations (no publishedAt) must become conflicting, NOT silently pick first!
  const winA = job("a", "tw-a", {
    publishedAt: null,
    publishedWindow: {
      precision: "relative",
      earliest: "2026-06-01T00:00:00Z",
      latest: "2026-06-01T12:00:00Z",
      originalText: "yesterday",
    },
    sources: [
      {
        provider: "a",
        postingId: "tw-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [],
      },
    ],
  });
  const winB = job("b", "tw-b", {
    publishedAt: null,
    publishedWindow: {
      precision: "relative",
      earliest: "2026-05-01T00:00:00Z",
      latest: "2026-05-02T00:00:00Z",
      originalText: "30+ days ago",
    },
    sources: [
      {
        provider: "b",
        postingId: "tw-b",
        url: sharedUrl,
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [],
      },
    ],
  });
  const conflictWinRes = await run(
    setup({ a: () => page([winA]), b: () => page([winB]) }, time),
    ["a", "b"],
  );
  assert.equal(conflictWinRes.opportunities[0].job.publishedAt, null);
  assert.equal(conflictWinRes.opportunities[0].job.publishedWindow, undefined);
  assert.equal(
    conflictWinRes.opportunities[0].job.fieldStates?.publishedAt,
    "conflicting",
  );

  // 2. Conflicting relative_posted_at evidence across sources must evaluate as conflicting, NOT pick first!
  const relConflictA = job("a", "rc-a", {
    publishedAt: null,
    sources: [
      {
        provider: "a",
        postingId: "rc-a",
        url: "https://boards.greenhouse.io/acme/jobs/9902",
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
  const relConflictB = job("b", "rc-b", {
    publishedAt: null,
    sources: [
      {
        provider: "b",
        postingId: "rc-b",
        url: "https://boards.greenhouse.io/acme/jobs/9902",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          {
            field: "relative_posted_at",
            excerpt: "20 days ago",
            status: "inferred",
          },
        ],
      },
    ],
  });
  const relConflictEng = setup(
    { a: () => page([relConflictA]), b: () => page([relConflictB]) },
    time,
  );
  const relStrict = await run(
    relConflictEng,
    ["a", "b"],
    {},
    { publishedFrom: "2026-06-01T00:00:00Z", unknownPolicy: "strict" },
  );
  assert.equal(relStrict.opportunities.length, 0);
  const relInclude = await run(
    relConflictEng,
    ["a", "b"],
    {},
    { publishedFrom: "2026-06-01T00:00:00Z", unknownPolicy: "include" },
  );
  assert.equal(relInclude.opportunities.length, 1);
  assert.equal(relInclude.opportunities[0].matchStatus, "uncertain");

  // 3. Explicit unknown fieldStates.publishedAt must NOT be upgraded to confirmed even if publishedWindow exists.
  const explicitUnknownWin = job("a", "unk-win", {
    publishedAt: null,
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-06-02T00:00:00Z",
      latest: "2026-06-02T23:59:59.999Z",
      originalText: "2026-06-02",
    },
    fieldStates: { publishedAt: "unknown" },
  });
  const unkWinEng = setup({ a: () => page([explicitUnknownWin]) }, time);
  const unkWinStrict = await run(
    unkWinEng,
    ["a"],
    {},
    { publishedFrom: "2026-06-01T00:00:00Z", unknownPolicy: "strict" },
  );
  assert.equal(unkWinStrict.opportunities.length, 0);

  // 4. Date-only observation + exact observation on same UTC calendar day reconciles to exact window;
  //    date-only on a different day conflicts.
  const dateOnlyRec = job("a", "do-a", {
    publishedAt: "2026-06-01T00:00:00Z",
    publishedWindow: {
      precision: "date-only",
      earliest: "2026-06-01T00:00:00Z",
      latest: "2026-06-01T23:59:59.999Z",
      originalText: "2026-06-01",
    },
    sources: [
      {
        provider: "a",
        postingId: "do-a",
        url: "https://boards.greenhouse.io/acme/jobs/9903",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [
          { field: "publishedAt", excerpt: "2026-06-01", status: "confirmed" },
        ],
      },
    ],
  });
  const exactSameDay = job("b", "do-b", {
    publishedAt: "2026-06-01T18:30:00Z",
    publishedWindow: {
      precision: "exact",
      earliest: "2026-06-01T18:30:00Z",
      latest: "2026-06-01T18:30:00Z",
    },
    sources: [
      {
        provider: "b",
        postingId: "do-b",
        url: "https://boards.greenhouse.io/acme/jobs/9903",
        retrievedAt: "2026-06-02T12:00:00Z",
        evidence: [],
      },
    ],
  });
  const mergedExact = await run(
    setup(
      { a: () => page([dateOnlyRec]), b: () => page([exactSameDay]) },
      time,
    ),
    ["a", "b"],
  );
  assert.equal(
    mergedExact.opportunities[0].job.publishedAt,
    "2026-06-01T18:30:00Z",
  );
  assert.equal(
    mergedExact.opportunities[0].job.publishedWindow?.precision,
    "exact",
  );
});
