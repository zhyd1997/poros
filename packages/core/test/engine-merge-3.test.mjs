import assert from "node:assert/strict";
import test from "node:test";
import { page, job, setup, run } from "./engine-helpers.mjs";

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
