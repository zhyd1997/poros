import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeSourceCorroboration,
  deduplicateJobs,
  jobOpportunitySchema,
} from "@workspace/core";
import {
  REF_MS,
  makeReqJob,
  partition,
  permutations3,
  runSyntheticSearch,
} from "./requisition-deduplication-helpers.mjs";

function record(provider, postingId, url, overrides = {}) {
  return makeReqJob({
    provider,
    postingId,
    company: "Acme",
    employerRequisitionId: "R123",
    applicationUrl: "https://apply.example/jobs/" + url,
    url: "https://source.example/jobs/" + postingId,
    evidence: [{ field: "observation", excerpt: postingId }],
    ...overrides,
  });
}

function check(records, expected) {
  const groups = expected.map((members) => ({
    sources: members.flatMap((r) => r.sources),
  }));
  for (const perm of permutations3(records)) {
    const once = deduplicateJobs(perm, REF_MS);
    assert.deepEqual(partition(once), partition(groups));
    for (const source of records.flatMap((r) => r.sources)) {
      const observed = once
        .flatMap((j) => j.sources)
        .filter((s) => s.url === source.url);
      assert.equal(observed.length, 1);
      assert.deepEqual(
        observed[0].evidence.slice(0, source.evidence.length),
        source.evidence,
      );
      assert.equal(
        observed[0].employerRequisitionId,
        source.employerRequisitionId,
      );
    }
    assert.deepEqual(deduplicateJobs(once, REF_MS), once);
    const parsed = JSON.parse(JSON.stringify(once)).map((job) =>
      jobOpportunitySchema.parse(job),
    );
    assert.deepEqual(deduplicateJobs(parsed, REF_MS), once);
  }
}

test("a shared posting URL outranks ambiguous R123 across all permutations", () => {
  const a = record("provider-a", "1001", 1);
  const b = record("provider-b", "2002", "1?utm_source=b");
  const c = record("provider-a", "1002", 2);
  check([a, b, c], [[a, b], [c]]);
});

test("ambiguous R123 with three distinct posting URLs stays unresolved", () => {
  const a = record("provider-a", "1001", 1);
  const b = record("provider-b", "2002", 3);
  const c = record("provider-a", "1002", 2);
  check([a, b, c], [[a], [b], [c]]);
});

test("same provider posting outranks a URL and compatible URL chains still merge", () => {
  const a = record("provider-a", "1001", 1);
  const b = record("provider-a", "1001", 2, {
    url: "https://index.example/jobs/2",
    employerRequisitionId: undefined,
  });
  const c = record("provider-c", "3003", 2, { employerRequisitionId: "R124" });
  check([a, b, c], [[a, b], [c]]);
  b.sources[0].provider = "provider-b";
  b.sources[0].url = a.applicationUrl;
  delete c.sources[0].employerRequisitionId;
  check([a, b, c], [[a, b, c]]);
});

for (const state of [
  "missing",
  "inferred",
  "unknown",
  "conflicting",
  "placeholder",
  "confirmed",
]) {
  test(
    "a URL merge preserves the original requisition scope for company state " +
      state,
    () => {
      const company = state === "placeholder" ? "Confidential Ltd." : "Acme";
      const a = record("provider-a", "1001", 1, {
        company: state === "missing" ? null : company,
        fieldStates: ["missing", "placeholder"].includes(state)
          ? undefined
          : { company: state },
      });
      const b = record("provider-b", "2002", 1, {
        company,
        employerRequisitionId: undefined,
      });
      const c = record("provider-c", "3003", 2, { company });
      check([a, b, c], state === "confirmed" ? [[a, b, c]] : [[a, b], [c]]);
      const [prior] = deduplicateJobs([a, b], REF_MS);
      const again = deduplicateJobs(
        [JSON.parse(JSON.stringify(prior)), c],
        REF_MS,
      );
      assert.equal(again.length, state === "confirmed" ? 1 : 2);
    },
  );
}

test("a legacy multi-source result cannot establish which source confirmed its company", () => {
  const a = record("provider-a", "1", 1);
  const b = record("provider-b", "2", 1, { employerRequisitionId: undefined });
  const c = record("provider-c", "3", 2);
  assert.equal(
    deduplicateJobs(
      [{ ...a, sources: [...a.sources, ...b.sources] }, c],
      REF_MS,
    ).length,
    2,
  );
});

test("a provider posting with two titles cannot gain a URL match after reconciliation", () => {
  const a = record("a", "1", 1);
  const b = record("a", "1", 1, {
    title: "Another title",
    url: "https://source.example/jobs/other",
  });
  const c = record("c", "3", 1);
  check([a, b, c], [[a, b], [c]]);
});

test("a second URL for the same provider posting cannot manufacture independent corroboration", async () => {
  const a = record("a", "1", 1);
  const b = record("b", "2", 1, { url: a.sources[0].url + "?trk=feed" });
  const repeat = record("a", "1", 1, { url: "https://another.example/jobs/1" });
  const baseline = await runSyntheticSearch({ a: [a], b: [b] });
  const result = await runSyntheticSearch({ a: [a, repeat], b: [b] });
  assert.equal(result.metadata.counts.unique, 1);
  const [{ job, contributions }] = result.opportunities;
  assert.equal(job.sources.length, 3);
  assert.deepEqual(analyzeSourceCorroboration(job), {
    uniqueProviders: 2,
    uniqueOriginIdentities: 1,
    repeatedObservations: 1,
    hasIndependentCorroboration: false,
  });
  const reliability = (entries) =>
    entries.find((c) => c.criterion === "sourceReliability")?.score;
  assert.ok(reliability(contributions) > 0);
  assert.equal(
    reliability(contributions),
    reliability(baseline.opportunities[0].contributions),
  );
});

test("requisition reconciliation retains application links and contradictory eligibility and publication evidence", () => {
  const a = record("a", "1", 1, { applicationUrl: "https://acme.test/jobs" });
  const b = record("b", "2", 2, { remoteEligible: true });
  b.publishedAt = "2026-11-01T09:00:00Z";
  const merged = deduplicateJobs([a, b], REF_MS);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].applicationUrl, b.applicationUrl);
  for (const field of ["publishedAt", "remoteEligible"]) {
    assert.equal(merged[0][field], null);
    assert.equal(merged[0].fieldStates[field], "conflicting");
    for (const source of merged[0].sources) {
      assert.ok(
        source.evidence.some(
          (e) => e.field === field && e.status === "conflicting",
        ),
      );
    }
  }
  assert.deepEqual(
    deduplicateJobs(JSON.parse(JSON.stringify(merged)), REF_MS),
    merged,
  );
});

test("internally contradictory historical records cannot provide a bridge to a new provider", () => {
  const a = record("a", "1", 1);
  const b = record("a", "2", 2);
  const c = record("c", "3", 1);
  const prior = { ...a, sources: [...a.sources, ...b.sources] };
  assert.equal(deduplicateJobs([prior, c], REF_MS).length, 2);
  prior.sources[1].provider = "b";
  prior.sources[1].employerRequisitionId = "R124";
  assert.equal(deduplicateJobs([prior, c], REF_MS).length, 2);
});

test("a requisition dispute survives only on summaries retaining a confirmed employer", () => {
  const original = record("feed", "1", 1);
  const conflicting = record("feed", "1", 1, {
    fieldStates: { company: "conflicting" },
    title: "Different role",
    url: "https://source.example/jobs/1?trk=second",
  });
  const peer = record("mirror", "2", 1);
  check([original, conflicting, peer], [[original, conflicting], [peer]]);
  const [summary, retained] = deduplicateJobs(
    [original, conflicting, peer],
    REF_MS,
  );
  assert.equal(summary.company, null);
  assert.equal(summary.fieldStates.company, "conflicting");
  assert.equal(summary.applicationUrlDisputed, true);
  assert.equal(summary.disputedIdentities, undefined);
  assert.deepEqual(retained.disputedIdentities, ["requisition"]);
});
