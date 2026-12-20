import assert from "node:assert/strict";
import test from "node:test";
import { createJobPostingsProvider } from "@workspace/providers";

const key = "test-only-jobpostings-key";
const ctx = {
  limit: 10,
  cursor: null,
  signal: new AbortController().signal,
};

function provider(rows) {
  return createJobPostingsProvider(
    {},
    {
      resolveCredential: async () => key,
      now: () => new Date("2026-05-01T00:00:00Z"),
      fetch: async () =>
        Response.json({
          code: 0,
          status: "ok",
          data: rows,
          meta: { has_more: false, next_cursor: null },
        }),
    },
  );
}

test("JobPostings mapper covers onsite, hybrid, sparse, and invalid rows", async () => {
  const page = await provider([
    {
      id: "onsite-1",
      title: "Office Engineer",
      company: { name: "Onsite Co" },
      location: {
        raw: "Berlin",
        city: "Berlin",
        region: "BE",
        country: "DE",
      },
      work_arrangement: "onsite",
      employment_type: "full_time",
      seniority: "mid",
      visa_sponsorship: false,
      skills: ["Go", "Go", ""],
      salary: { min: 80000, max: 90000, currency: "EUR", period: "year" },
      language: "de",
      description: "Build APIs",
      url: "https://jobs.example.invalid/onsite-1",
      posted_at: "2026-04-01T00:00:00Z",
      updated_at: "2026-04-02T00:00:00Z",
      first_seen_at: "2026-04-01T01:00:00Z",
      attribution: "Example Board",
      license: "CC-BY",
    },
    {
      id: "hybrid-1",
      title: "Hybrid Engineer",
      work_arrangement: "hybrid",
      apply_url: "https://jobs.example.invalid/hybrid-1",
      salary: { min: 120000, max: 100000, currency: "USD", period: "year" },
      description_snippet: "Hybrid role",
    },
    {
      id: "sparse-1",
      title: "Sparse Role",
      url: "https://jobs.example.invalid/sparse-1",
    },
    { id: "bad" },
    {
      id: "secret-1",
      title: "Secret Role",
      url: "https://jobs.example.invalid/secret-1",
      description: key,
    },
  ]).searchPage({ text: "Engineer", filters: {} }, ctx);

  assert.equal(page.opportunities.length, 3);
  const onsite = page.opportunities.find(
    (job) => job.title === "Office Engineer",
  );
  assert.equal(onsite.remoteEligible, false);
  assert.equal(onsite.company, "Onsite Co");
  assert.equal(onsite.visaSponsorship, false);
  assert.deepEqual(onsite.requiredSkills, ["Go"]);
  assert.equal(onsite.salary.min, 80000);
  const hybrid = page.opportunities.find(
    (job) => job.title === "Hybrid Engineer",
  );
  assert.equal(hybrid.remoteEligible, false);
  assert.equal(hybrid.salary, null);
  assert.ok(page.errors.some((error) => error.code === "invalid-response"));
});
