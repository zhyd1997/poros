import assert from "node:assert/strict";
import test from "node:test";
import {
  usage,
  page,
  job,
  setup,
  run,
  manualClock,
} from "./engine-helpers.mjs";

test("merges canonical posting URLs, keeps separate IDs and records conflicting eligibility", async () => {
  const a = job("a", "1", {
    applicationUrl: "https://acme.org/jobs/55?utm_source=x#apply",
  });
  const b = job("b", "other", {
    remoteEligible: false,
    applicationUrl: "https://acme.org/jobs/55",
  });
  const c = job("a", "2");
  const engine = setup({ a: () => page([a, c]), b: () => page([b]) });
  const result = await run(engine, ["b", "a"]);
  assert.equal(result.metadata.counts.unique, 2);
  const merged = result.opportunities.find(
    (entry) => entry.job.sources.length === 2,
  );
  assert.equal(merged.job.remoteEligible, null);
  assert.equal(
    (await run(engine, ["a", "b"], {}, { remote: true })).opportunities.length,
    1,
  );
});

test("distinct requisitions sharing an application URL survive, costs with mixed currencies remain unknown", async () => {
  const common = { applicationUrl: "https://example.org/jobs/shared" };
  const engine = setup({
    a: () => ({
      ...page([job("a", "x", common), job("a", "y", common)]),
      usage: { ...usage, reportedCost: { currency: "USD", amount: 2 } },
    }),
    b: () => ({
      ...page(),
      usage: { ...usage, reportedCost: { currency: "EUR", amount: 1 } },
    }),
  });
  const result = await run(engine, ["a", "b"]);
  assert.equal(result.metadata.counts.unique, 2);
  assert.equal(result.metadata.usage.reportedCost, null);
});

test("cross-provider ATS canonicalization merges equivalent Greenhouse/Lever/Ashby URLs while keeping distinct requisitions separate", async () => {
  const gh1 = job("a", "gh-a", {
    title: "Frontend Engineer",
    locations: ["London, UK"],
    sources: [
      {
        provider: "a",
        postingId: "gh-a",
        url: "https://boards.greenhouse.io/acme/jobs/42?utm_source=feed",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const gh2 = job("b", "gh-b", {
    title: "Frontend Engineer",
    locations: ["London"],
    sources: [
      {
        provider: "b",
        postingId: "gh-b",
        url: "https://job-boards.greenhouse.io/acme/jobs/42/?gh_src=abc",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const lever1 = job("a", "lv-a", {
    title: "Staff Engineer",
    sources: [
      {
        provider: "a",
        postingId: "lv-a",
        url: "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const lever2 = job("b", "lv-b", {
    title: "Staff Engineer",
    applicationUrl:
      "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply?lever-origin=applied",
    sources: [
      {
        provider: "b",
        postingId: "lv-b",
        url: "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  // Separate requisition with identical title and company but distinct URL must NOT merge.
  const distinctReq = job("b", "lv-other", {
    title: "Staff Engineer",
    sources: [
      {
        provider: "b",
        postingId: "lv-other",
        url: "https://jobs.lever.co/acme/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const engine = setup({
    a: () => page([gh1, lever1]),
    b: () => page([gh2, lever2, distinctReq]),
  });
  const result = await run(engine, ["a", "b"]);
  assert.equal(result.metadata.counts.unique, 3);
  const ghMerged = result.opportunities.find(
    (o) => o.job.title === "Frontend Engineer",
  );
  assert.equal(ghMerged.job.sources.length, 2);
  // "London" and "London, UK" reconcile cleanly to the more specific canonical location.
  assert.deepEqual(ghMerged.job.locations, ["London, UK"]);
  assert.equal(ghMerged.job.fieldStates.locations, "confirmed");
  const leverMerged = result.opportunities.find(
    (o) => o.job.sources.length === 2 && o.job.title === "Staff Engineer",
  );
  assert.ok(leverMerged);
});

test("field-specific merging unions skills, prefers richer excerpts, orders updatedAt chronologically, reconciles precision, and preserves confirmed-vs-inferred conflicts", async () => {
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/777";
  const a = job("a", "a-1", {
    title: "Staff Engineer",
    company: "Acme, Inc.",
    excerpt: "Short snippet",
    requiredSkills: ["TypeScript"],
    locations: ["London"],
    updatedAt: "2026-05-01T10:00:00Z",
    publishedAt: "2026-04-28T00:00:00Z",
    remoteEligible: true,
    salary: { min: 150000, max: null, currency: "USD", period: "year" },
    fieldStates: {
      company: "confirmed",
      requiredSkills: "confirmed",
      locations: "confirmed",
      updatedAt: "confirmed",
      publishedAt: "confirmed",
      remoteEligible: "confirmed",
      salary: "confirmed",
    },
    sources: [
      {
        provider: "a",
        postingId: "a-1",
        url: sharedUrl,
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [
          { field: "publishedAt", excerpt: "2026-04-28", status: "confirmed" },
        ],
      },
    ],
  });
  const b = job("b", "b-1", {
    title: "Staff Engineer",
    company: "Acme",
    excerpt:
      "Detailed staff engineering role leading distributed TypeScript and Rust systems across Europe.",
    requiredSkills: ["typescript", "Rust", "React"],
    locations: ["London, UK"],
    updatedAt: "2026-05-05T15:30:00Z",
    publishedAt: "2026-04-28T14:20:00Z",
    remoteEligible: false,
    salary: { min: 150000, max: 190000, currency: "USD", period: "year" },
    fieldStates: {
      company: "confirmed",
      requiredSkills: "inferred",
      locations: "confirmed",
      updatedAt: "confirmed",
      publishedAt: "confirmed",
      remoteEligible: "inferred",
      salary: "confirmed",
    },
    sources: [
      {
        provider: "b",
        postingId: "b-1",
        url: "https://job-boards.greenhouse.io/acme/jobs/777?gh_src=feed",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  });

  const engine = setup({ a: () => page([a]), b: () => page([b]) });
  const res = await run(engine, ["b", "a"]);
  assert.equal(res.metadata.counts.unique, 1);
  const merged = res.opportunities[0].job;
  assert.deepEqual(merged.requiredSkills, ["TypeScript", "Rust", "React"]);
  assert.match(merged.excerpt, /distributed TypeScript and Rust/);
  assert.equal(merged.updatedAt, "2026-05-05T15:30:00Z");
  assert.equal(merged.fieldStates.updatedAt, "confirmed");
  assert.equal(merged.publishedAt, "2026-04-28T14:20:00Z");
  assert.equal(merged.fieldStates.publishedAt, "confirmed");
  assert.deepEqual(merged.locations, ["London, UK"]);
  assert.equal(merged.fieldStates.locations, "confirmed");
  assert.deepEqual(merged.salary, {
    min: 150000,
    max: 190000,
    currency: "USD",
    period: "year",
  });
  // Confirmed true vs inferred false retains confirmed value, downgrades state to inferred,
  // and preserves contradictory evidence.
  assert.equal(merged.remoteEligible, true);
  assert.equal(merged.fieldStates.remoteEligible, "inferred");
  assert.ok(
    merged.sources.some((s) =>
      s.evidence.some(
        (e) => e.field === "remoteEligible" && e.status === "conflicting",
      ),
    ),
  );

  // Genuine confirmed location conflict (London vs Berlin on same postingId) marks conflicting.
  const c1 = job("a", "same-id", { locations: ["London"] });
  const c2 = job("a", "same-id", { locations: ["Berlin"] });
  const conflictRes = await run(setup({ a: () => page([c1, c2]) }), ["a"]);
  assert.equal(conflictRes.opportunities[0].job.locations, null);
  assert.equal(
    conflictRes.opportunities[0].job.fieldStates.locations,
    "conflicting",
  );
});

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

test("deduplication preserves complementary bounded searchable content without duplicating text or leaking internal content", async () => {
  const { attachSearchableContent, getSearchableContent } =
    await import("@workspace/core");
  const sharedUrl = "https://boards.greenhouse.io/acme/jobs/7788";

  const longA = job("a", "sc-a", {
    title: "Staff Platform Engineer",
    excerpt:
      "Long primary description about TypeScript and distributed systems.",
    requiredSkills: null,
    sources: [
      {
        provider: "a",
        postingId: "sc-a",
        url: sharedUrl,
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(
    longA,
    "Long primary description about TypeScript and distributed systems. " +
      "Platform engineering responsibilities. ".repeat(60),
  );

  const compB = job("b", "sc-b", {
    title: "Staff Platform Engineer",
    excerpt: "Short summary mentioning WebAssembly and GraphQL federation.",
    requiredSkills: null,
    sources: [
      {
        provider: "b",
        postingId: "sc-b",
        url: "https://job-boards.greenhouse.io/acme/jobs/7788",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(
    compB,
    "Platform engineering responsibilities. Short summary mentioning WebAssembly and GraphQL federation.",
  );

  const engine = setup({ a: () => page([longA]), b: () => page([compB]) });
  // Keyword present ONLY in the shorter duplicate source MUST still match includeKeywords!
  const matched = await run(
    engine,
    ["a", "b"],
    {},
    { includeKeywords: ["TypeScript", "WebAssembly"] },
  );
  assert.equal(matched.opportunities.length, 1);
  // Keyword present ONLY in the shorter duplicate source MUST also trigger excludeKeywords!
  const excluded = await run(
    engine,
    ["a", "b"],
    {},
    { excludeKeywords: ["GraphQL"] },
  );
  assert.equal(excluded.opportunities.length, 0);

  // Display excerpt stays clean (longest display excerpt) and raw searchable text never leaks in JSON.
  assert.equal(
    matched.opportunities[0].job.excerpt,
    "Long primary description about TypeScript and distributed systems.",
  );
  assert.ok(!JSON.stringify(matched).includes("WebAssembly"));
  const internalMerged = getSearchableContent(matched.opportunities[0].job);
  assert.ok(internalMerged);
  assert.ok(internalMerged.length <= 32_768);
  assert.match(internalMerged, /WebAssembly/);

  // Equivalent descriptions must NOT be duplicated.
  const dup1 = job("a", "dup-eq-a", {
    title: "Backend Engineer",
    excerpt: "Build resilient Go services.",
    sources: [
      {
        provider: "a",
        postingId: "dup-eq-a",
        url: "https://boards.greenhouse.io/acme/jobs/7789",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const dup2 = job("b", "dup-eq-b", {
    title: "Backend Engineer",
    excerpt: "Build   resilient  go  services.",
    sources: [
      {
        provider: "b",
        postingId: "dup-eq-b",
        url: "https://boards.greenhouse.io/acme/jobs/7789",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(dup1, "Build resilient Go services.");
  attachSearchableContent(dup2, "Build   resilient  go  services.");
  const eqRes = await run(
    setup({ a: () => page([dup1]), b: () => page([dup2]) }),
    ["a", "b"],
  );
  assert.equal(
    getSearchableContent(eqRes.opportunities[0].job),
    "Build resilient Go services.",
  );

  // Even when Source A hits the 32 KiB cap, complementary text from Source B stays bounded <= 32 KiB and searchable!
  const hugeA = job("a", "huge-a", {
    title: "Systems Engineer",
    sources: [
      {
        provider: "a",
        postingId: "huge-a",
        url: "https://boards.greenhouse.io/acme/jobs/7790",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  const smallB = job("b", "huge-b", {
    title: "Systems Engineer",
    sources: [
      {
        provider: "b",
        postingId: "huge-b",
        url: "https://boards.greenhouse.io/acme/jobs/7790",
        retrievedAt: "2026-06-02T00:00:00Z",
        evidence: [],
      },
    ],
  });
  attachSearchableContent(
    hugeA,
    "Core systems engineering work. ".repeat(1200),
  );
  attachSearchableContent(
    smallB,
    "Unique requirement: Zig and eBPF kernel tracing.",
  );
  const hugeRes = await run(
    setup({ a: () => page([hugeA]), b: () => page([smallB]) }),
    ["a", "b"],
    {},
    { includeKeywords: ["Zig", "eBPF"] },
  );
  assert.equal(hugeRes.opportunities.length, 1);
  assert.ok(
    getSearchableContent(hugeRes.opportunities[0].job).length <= 32_768,
  );
});
