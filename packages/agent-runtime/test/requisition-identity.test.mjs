import assert from "node:assert/strict";
import test from "node:test";
import { deduplicateJobs } from "@workspace/core";
import { computeOpportunityId, projectSearchResult } from "../dist/index.js";
import { makeFullJob, makeResult } from "./branch-coverage-helpers.mjs";

function job(provider = "ats", postingId = "001", id = "R123") {
  const url = "https://acme.test/jobs/42";
  return makeFullJob({
    applicationUrl: url,
    sources: [
      {
        provider,
        postingId,
        ...(id ? { employerRequisitionId: id } : {}),
        url: "https://" + provider + ".test/jobs/" + postingId,
        evidence: [],
        retrievedAt: "2026-12-01T00:00:00Z",
      },
    ],
    fieldStates: undefined,
    publishedWindow: undefined,
    geoEligibility: undefined,
  });
}

test("scoped requisitions survive new providers, employer suffixes, tracking and new URLs", () => {
  const a = job();
  const b = {
    ...job("feed", "002", " ｒ１２３ "),
    company: "Acme Ltd.",
    applicationUrl: "https://feed.test/jobs/123?trk=1",
  };
  const [merged] = deduplicateJobs([a, b]);
  assert.equal(merged.sources.length, 2);
  const id = computeOpportunityId(a);
  for (const record of [
    b,
    merged,
    { ...merged, sources: merged.sources.toReversed() },
  ]) {
    assert.equal(computeOpportunityId(record), id);
  }
  assert.notEqual(computeOpportunityId(job("feed", "002", "R124")), id);
  assert.notEqual(computeOpportunityId({ ...a, company: "Other" }), id);
  assert.notEqual(
    computeOpportunityId({ ...a, fieldStates: { company: "inferred" } }),
    id,
  );
});

test("disputed requisitions and shared URLs cannot hide conflicting provider postings", () => {
  for (const req of ["R123", null]) {
    const jobs = [job("ats", "001", req), job("ats", "002", req)];
    const forward = deduplicateJobs(jobs);
    const reverse = deduplicateJobs(jobs.toReversed());
    assert.equal(forward.length, 2);
    assert.equal(new Set(forward.map(computeOpportunityId)).size, 2);
    assert.deepEqual(
      forward.map(computeOpportunityId),
      reverse.map(computeOpportunityId).reverse(),
    );
  }
});

test("all projections honor an existing explicit ID", () => {
  const result = makeResult({ id: "opp_0123456789abcdef" });
  for (const projection of ["compact", "standard", "full"]) {
    assert.equal(
      projectSearchResult(result, projection).opportunities[0].job.id,
      "opp_0123456789abcdef",
    );
  }
});

test("undisputed legacy URL IDs remain stable independent of tracking and source order", () => {
  const legacy = makeFullJob({ applicationUrl: "https://acme.test/jobs/42" });
  assert.equal(computeOpportunityId(legacy), "opp_8687c34cbdcd154a");
  assert.equal(
    computeOpportunityId({
      ...legacy,
      applicationUrl: "https://acme.test/jobs/42/?gclid=x&trk=foo#fragment",
    }),
    computeOpportunityId(legacy),
  );
  legacy.applicationUrl = null;
  assert.equal(
    computeOpportunityId(legacy),
    computeOpportunityId({ ...legacy, sources: legacy.sources.toReversed() }),
  );
  assert.equal(computeOpportunityId(makeFullJob()), "opp_372e8b6a2cb7118e");
});

test("repeated generic application links do not collapse different postings", () => {
  const records = ["001", "002"].map((id) => ({
    ...job("ats", id, null),
    applicationUrl: "https://acme.test/careers",
  }));
  const retained = deduplicateJobs(records);
  assert.equal(new Set(retained.map(computeOpportunityId)).size, 2);
});

test("a unique supplied ID survives reconciliation regardless of which provider supplies it", () => {
  const a = job();
  const b = { ...job("feed", "2"), id: "opp_0011223344556677" };
  for (const records of [
    [a, b],
    [b, a],
  ]) {
    const [merged] = deduplicateJobs(records);
    assert.equal(computeOpportunityId(merged), b.id);
  }
});
