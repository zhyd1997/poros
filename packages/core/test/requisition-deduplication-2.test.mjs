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
  permutations3,
} from "./requisition-deduplication-helpers.mjs";

test("prevents cross-employer, cross-location, cross-title, same-provider-posting, and shared-URL requisition conflicts", () => {
  // Case 3: Different employers reusing the same requisition ID
  const empA = makeReqJob({
    provider: "provider-a",
    postingId: "e-1",
    company: "Synthetic Systems",
    employerRequisitionId: "R123",
    url: "https://careers.synthetic.example/jobs/e-1",
    applicationUrl: null,
  });
  const empB = makeReqJob({
    provider: "provider-b",
    postingId: "e-2",
    company: "Horizon Synthetic",
    employerRequisitionId: "R123",
    url: "https://careers.horizon.example/jobs/e-2",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([empA, empB], REF_MS).length, 2);

  // Case 5: Identical provider-local postingIds across unrelated providers
  const sameLocalA = makeReqJob({
    provider: "provider-a",
    postingId: "1001",
    url: "https://careers.synthetic.example/jobs/1001",
    applicationUrl: null,
  });
  const sameLocalB = makeReqJob({
    provider: "provider-b",
    postingId: "1001",
    url: "https://talent.synthetic-ats.example/postings/1001",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([sameLocalA, sameLocalB], REF_MS).length, 2);

  // Case 7: Incompatible locations and differing titles despite same employer + R123
  const london = makeReqJob({
    provider: "provider-a",
    postingId: "loc-1",
    employerRequisitionId: "R123",
    locations: ["London"],
    url: "https://careers.synthetic.example/jobs/loc-1",
    applicationUrl: null,
  });
  const berlin = makeReqJob({
    provider: "provider-b",
    postingId: "loc-2",
    employerRequisitionId: "R123",
    locations: ["Berlin, Germany"],
    url: "https://talent.synthetic-ats.example/postings/loc-2",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([london, berlin], REF_MS).length, 2);

  const diffTitle = makeReqJob({
    provider: "provider-b",
    postingId: "tit-2",
    title: "Principal Systems Engineer",
    employerRequisitionId: "R123",
    locations: ["London"],
    url: "https://talent.synthetic-ats.example/postings/tit-2",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([london, diffTitle], REF_MS).length, 2);

  // Case 8a: Conflicting explicit requisition IDs sharing the exact same canonical URL
  const sharedUrl = "https://boards.greenhouse.io/synthetic/jobs/7777";
  const sharedR123 = makeReqJob({
    provider: "provider-a",
    postingId: "s-1",
    employerRequisitionId: "R123",
    url: sharedUrl,
    applicationUrl: sharedUrl,
  });
  const sharedR124 = makeReqJob({
    provider: "provider-b",
    postingId: "s-2",
    employerRequisitionId: "R124",
    url: `${sharedUrl}?utm_source=feed`,
    applicationUrl: sharedUrl,
  });
  assert.equal(deduplicateJobs([sharedR123, sharedR124], REF_MS).length, 2);

  // Case 8b: Same provider with distinct postingIds sharing R123 still honors provider postingId conflict
  const sameProv1 = makeReqJob({
    provider: "provider-a",
    postingId: "post-1",
    employerRequisitionId: "R123",
    url: "https://careers.synthetic.example/jobs/post-1",
    applicationUrl: null,
  });
  const sameProv2 = makeReqJob({
    provider: "provider-a",
    postingId: "post-2",
    employerRequisitionId: "R123",
    url: "https://careers.synthetic.example/jobs/post-2",
    applicationUrl: null,
  });
  assert.equal(deduplicateJobs([sameProv1, sameProv2], REF_MS).length, 2);
});

test("ambiguous record without requisition ID never bridges conflicting explicit requisitions across all 6 permutations", () => {
  const url1 = "https://careers.synthetic.example/jobs/shared-1";
  const url2 = "https://talent.synthetic-ats.example/postings/shared-2";

  const req123 = makeReqJob({
    provider: "provider-a",
    postingId: "r-123",
    employerRequisitionId: "R123",
    evidence: [{ field: "original", excerpt: "observed" }],
    url: url1,
    applicationUrl: url1,
  });
  const req124 = makeReqJob({
    provider: "provider-b",
    postingId: "r-124",
    employerRequisitionId: "R124",
    url: url2,
    applicationUrl: url2,
  });
  const bridge = makeReqJob({
    provider: "provider-c",
    postingId: "bridge-1",
    evidence: [{ field: "original", excerpt: "observed" }],
    url: url1,
    applicationUrl: url2,
  });

  for (const perm of permutations3([req123, req124, bridge])) {
    const deduped = deduplicateJobs(perm, REF_MS);
    assert.deepEqual(
      deduped.map((job) => job.sources.map((s) => s.postingId)).sort(),
      [["bridge-1"], ["r-123"], ["r-124"]],
    );
    for (const original of perm) {
      assert.deepEqual(
        deduped.find(
          (job) => job.sources[0].provider === original.sources[0].provider,
        )?.sources,
        original.sources,
      );
    }
    assert.deepEqual(
      deduplicateJobs(JSON.parse(JSON.stringify(deduped)), REF_MS),
      deduped,
    );
    for (const job of deduped) {
      const reqIds = new Set(
        job.sources.map((s) => s.employerRequisitionId).filter(Boolean),
      );
      assert.ok(
        reqIds.size <= 1,
        `Conflicting requisitions bridged into one opportunity: ${[...reqIds]}`,
      );
    }
    assert.deepEqual(deduplicateJobs(deduped, REF_MS), deduped);
  }
});

test("validates schema strictly, ignores unconfirmed/placeholder employer scopes or sentinel requisition IDs, and guards source corroboration", () => {
  // Empty, whitespace-only, punctuation-only, or control-char requisition IDs fail strict schema validation
  for (const bad of ["", "   ", "---", "R123\n456", "X".repeat(129)]) {
    const candidate = makeReqJob({
      provider: "provider-a",
      postingId: "bad-1",
      employerRequisitionId: bad,
      url: "https://careers.synthetic.example/jobs/bad-1",
      applicationUrl: null,
    });
    assert.equal(jobOpportunitySchema.safeParse(candidate).success, false);
  }

  for (const sentinel of ["N/A", "na", "None", "TBD", "unknown", "pending"]) {
    const left = makeReqJob({
      provider: "provider-a",
      postingId: "s-1",
      employerRequisitionId: sentinel,
      url: "https://careers.synthetic.example/jobs/s-1",
      applicationUrl: null,
    });
    const right = makeReqJob({
      provider: "provider-b",
      postingId: "s-2",
      employerRequisitionId: sentinel,
      url: "https://talent.synthetic-ats.example/postings/s-2",
      applicationUrl: null,
    });
    assert.equal(deduplicateJobs([left, right], REF_MS).length, 2);
  }

  // Unconfirmed, inferred, null, suffix-only, or placeholder company names never emit global requisition merges
  for (const companyCase of [
    { company: null },
    { company: "Synthetic Systems", fieldStates: { company: "inferred" } },
    { company: "Synthetic Systems", fieldStates: { company: "unknown" } },
    { company: "Confidential" },
    { company: "Stealth Startup" },
    { company: "Inc." },
  ]) {
    const left = makeReqJob({
      provider: "provider-a",
      postingId: "u-1",
      employerRequisitionId: "R123",
      url: "https://careers.synthetic.example/jobs/u-1",
      applicationUrl: null,
      ...companyCase,
    });
    const right = makeReqJob({
      provider: "provider-b",
      postingId: "u-2",
      employerRequisitionId: "R123",
      url: "https://talent.synthetic-ats.example/postings/u-2",
      applicationUrl: null,
      ...companyCase,
    });
    assert.equal(deduplicateJobs([left, right], REF_MS).length, 2);
  }

  // Same non-ATS page URL across 2 providers merged via R123 does NOT inflate hasIndependentCorroboration
  const sameNonAtsA = makeReqJob({
    provider: "provider-a",
    postingId: "na-1",
    employerRequisitionId: "R123",
    url: "https://careers.synthetic.example/roles/senior-systems?utm_source=a",
    applicationUrl: null,
  });
  const sameNonAtsB = makeReqJob({
    provider: "provider-b",
    postingId: "nb-2",
    employerRequisitionId: "R123",
    url: "https://careers.synthetic.example/roles/senior-systems?utm_source=b",
    applicationUrl: null,
  });
  const [mergedSamePage] = deduplicateJobs([sameNonAtsA, sameNonAtsB], REF_MS);
  const corr = analyzeSourceCorroboration(mergedSamePage);
  assert.equal(corr.uniqueProviders, 2);
  assert.equal(corr.uniqueOriginIdentities, 1);
  assert.equal(corr.hasIndependentCorroboration, false);
});
