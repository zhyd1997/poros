import assert from "node:assert/strict";
import test from "node:test";
import { deduplicateJobs, jobOpportunitySchema } from "@workspace/core";
import {
  REF_MS,
  assertDisjointBaselineIdentities,
  createIssue71Fixture,
  makeReqJob,
  permutations3,
  runSyntheticSearch,
} from "./requisition-deduplication-helpers.mjs";

test("Issue #71 primary fixture: merges cross-provider R123 across London location variants, preserves C (R124), and is invariant across all 6 permutations", async () => {
  const { recordA, recordB, recordC } = createIssue71Fixture();
  assertDisjointBaselineIdentities([recordA, recordB, recordC]);

  let canonicalMerged = null;
  let canonicalSingle = null;

  for (const perm of permutations3([recordA, recordB, recordC])) {
    const deduped = deduplicateJobs(perm, REF_MS);
    assert.equal(deduped.length, 2, "Expected exactly 2 unique opportunities");

    // Idempotence on every permutation output
    assert.deepEqual(deduplicateJobs(deduped, REF_MS), deduped);

    const merged = deduped.find((job) => job.sources.length === 2);
    const single = deduped.find((job) => job.sources.length === 1);
    assert.ok(merged, "Expected merged A+B opportunity with 2 sources");
    assert.ok(single, "Expected independent C opportunity with 1 source");

    assert.deepEqual(
      merged.sources.map((s) => ({
        provider: s.provider,
        postingId: s.postingId,
        employerRequisitionId: s.employerRequisitionId,
        url: s.url,
      })),
      [
        {
          provider: "provider-a",
          postingId: "pa-1001",
          employerRequisitionId: "R123",
          url: "https://careers.synthetic.example/jobs/pa-1001",
        },
        {
          provider: "provider-b",
          postingId: "pb-2002",
          employerRequisitionId: "R123",
          url: "https://talent.synthetic-ats.example/postings/pb-2002",
        },
      ],
    );
    assert.deepEqual(merged.locations, [
      "London, London, City of, United Kingdom",
    ]);
    assert.equal(merged.fieldStates?.locations, "confirmed");

    // All source evidence preserved on merged A+B
    const mergedExcerpts = merged.sources.flatMap((s) =>
      s.evidence.map((e) => e.excerpt),
    );
    assert.ok(mergedExcerpts.includes("London"));
    assert.ok(
      mergedExcerpts.includes("London, London, City of, United Kingdom"),
    );

    // Record C remains separate
    assert.equal(single.sources[0].postingId, "pa-1002");
    assert.equal(single.sources[0].employerRequisitionId, "R124");
    assert.equal(
      single.sources[0].url,
      "https://careers.synthetic.example/jobs/pa-1002",
    );
    assert.deepEqual(single.locations, ["London"]);

    if (canonicalMerged === null) {
      canonicalMerged = merged;
      canonicalSingle = single;
    } else {
      assert.deepEqual(merged, canonicalMerged);
      assert.deepEqual(single, canonicalSingle);
    }
  }

  // Also verify full SearchEngine execution produces 2 ranked opportunities
  const searchRes = await runSyntheticSearch({
    "provider-a": [recordA, recordC],
    "provider-b": [recordB],
  });
  assert.equal(searchRes.metadata.status, "complete");
  assert.equal(searchRes.metadata.counts.retrieved, 3);
  assert.equal(searchRes.metadata.counts.valid, 3);
  assert.equal(searchRes.metadata.counts.unique, 2);
  assert.equal(searchRes.metadata.counts.returned, 2);
  assert.equal(searchRes.opportunities.length, 2);
});

test("requisition deduplication merges legal-suffix company variants and conservative ID casing/whitespace while preserving leading zeros and punctuation", () => {
  const a = makeReqJob({
    provider: "provider-a",
    postingId: "a-1",
    company: "Synthetic Systems Ltd.",
    employerRequisitionId: "  jr-0042.1 ",
    url: "https://careers.synthetic.example/jobs/a-1",
    applicationUrl: null,
  });
  const b = makeReqJob({
    provider: "provider-b",
    postingId: "b-1",
    company: "Synthetic Systems",
    employerRequisitionId: "JR-0042.1",
    url: "https://talent.synthetic-ats.example/postings/b-1",
    applicationUrl: null,
  });
  const merged = deduplicateJobs([a, b], REF_MS);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].sources.length, 2);

  // Leading zeros ("00123" vs "123") and punctuation ("R-12-3" vs "R1-23") must NOT collide
  const zeroPadded = makeReqJob({
    provider: "provider-a",
    postingId: "z-1",
    employerRequisitionId: "00123",
    url: "https://careers.synthetic.example/jobs/z-1",
    applicationUrl: null,
  });
  const unpadded = makeReqJob({
    provider: "provider-b",
    postingId: "z-2",
    employerRequisitionId: "123",
    url: "https://talent.synthetic-ats.example/postings/z-2",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([zeroPadded, unpadded], REF_MS).length, 2);

  const punctA = makeReqJob({
    provider: "provider-a",
    postingId: "p-1",
    employerRequisitionId: "R-12-3",
    url: "https://careers.synthetic.example/jobs/p-1",
    applicationUrl: null,
  });
  const punctB = makeReqJob({
    provider: "provider-b",
    postingId: "p-2",
    employerRequisitionId: "R1-23",
    url: "https://talent.synthetic-ats.example/postings/p-2",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([punctA, punctB], REF_MS).length, 2);
});

test("rejects raw control characters and normalized placeholders before key generation", () => {
  for (const invalid of [
    "\nR123",
    "R123\t",
    "R\n123",
    "R\u0000123",
    "Ｎ／Ａ",
    "㍍".repeat(40),
  ]) {
    const create = (provider) =>
      makeReqJob({
        provider,
        postingId: "1",
        employerRequisitionId: invalid,
        url: "https://example.test/jobs/" + provider,
        applicationUrl: null,
      });
    assert.equal(jobOpportunitySchema.safeParse(create("a")).success, false);
    assert.equal(deduplicateJobs([create("a"), create("b")], REF_MS).length, 2);
  }
});
