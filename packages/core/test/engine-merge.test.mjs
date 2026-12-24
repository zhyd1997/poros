import assert from "node:assert/strict";
import test from "node:test";
import { usage, page, job, setup, run } from "./engine-helpers.mjs";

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
