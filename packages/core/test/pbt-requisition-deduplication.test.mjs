import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { deduplicateJobs } from "@workspace/core";
import { assertSyncProperty, makeSyntheticJob } from "./pbt-helpers.mjs";

const REF_MS = Date.parse("2026-12-10T12:00:00.000Z");

test("PBT employer requisition deduplication: permutation-invariant cross-provider merge, cross-employer isolation, and leading-zero preservation", () => {
  const arbReqScenario = fc.record({
    reqNum: fc.integer({ min: 1, max: 999 }),
    leadingZeros: fc.integer({ min: 1, max: 3 }),
    sep: fc.constantFrom("-", "_", ".", "/"),
    upper: fc.boolean(),
  });

  assertSyncProperty(
    fc.property(arbReqScenario, ({ reqNum, leadingZeros, sep, upper }) => {
      const padded = `${"0".repeat(leadingZeros)}${reqNum}`;
      const unpadded = String(reqNum);
      const reqA = `${upper ? "REQ" : "req"}${sep}${padded}`;
      const reqB = `  ${upper ? "req" : "REQ"}${sep}${padded} `;
      const reqOther = `REQ${sep}${unpadded}`;

      const a = makeSyntheticJob("prov-a", `pa-${reqNum}`, {
        title: "Senior Systems Engineer",
        company: "Synthetic Systems Ltd.",
        locations: ["London"],
        url: `https://careers.synthetic.example/jobs/pa-${reqNum}`,
        applicationUrl: null,
        sources: [
          {
            provider: "prov-a",
            postingId: `pa-${reqNum}`,
            employerRequisitionId: reqA,
            url: `https://careers.synthetic.example/jobs/pa-${reqNum}`,
            retrievedAt: "2026-12-10T12:00:00.000Z",
            evidence: [{ field: "req", excerpt: reqA, status: "confirmed" }],
          },
        ],
      });
      const b = makeSyntheticJob("prov-b", `pb-${reqNum}`, {
        title: "Senior Systems Engineer",
        company: "Synthetic Systems",
        locations: ["London, London, City of, United Kingdom"],
        url: `https://talent.synthetic-ats.example/postings/pb-${reqNum}`,
        applicationUrl: null,
        sources: [
          {
            provider: "prov-b",
            postingId: `pb-${reqNum}`,
            employerRequisitionId: reqB,
            url: `https://talent.synthetic-ats.example/postings/pb-${reqNum}`,
            retrievedAt: "2026-12-10T12:00:00.000Z",
            evidence: [
              { field: "req", excerpt: reqB.trim(), status: "confirmed" },
            ],
          },
        ],
      });
      const unpaddedJob = {
        ...a,
        sources: [
          {
            ...a.sources[0],
            postingId: `pa-u-${reqNum}`,
            employerRequisitionId: reqOther,
            url: `https://careers.synthetic.example/jobs/pa-u-${reqNum}`,
          },
        ],
      };
      const otherEmployer = {
        ...b,
        company: "Globex Synthetic Corp",
        sources: [
          {
            ...b.sources[0],
            postingId: `pb-g-${reqNum}`,
            url: `https://talent.globex.example/postings/pb-g-${reqNum}`,
          },
        ],
      };

      const forward = deduplicateJobs(
        [a, b, unpaddedJob, otherEmployer],
        REF_MS,
      );
      const reverse = deduplicateJobs(
        [otherEmployer, unpaddedJob, b, a],
        REF_MS,
      );
      assert.equal(forward.length, 3);
      assert.equal(reverse.length, 3);
      assert.deepEqual(deduplicateJobs(forward, REF_MS), forward);
      assert.deepEqual(
        forward.find((j) => j.sources.length === 2),
        reverse.find((j) => j.sources.length === 2),
      );
    }),
    { seedOffset: 204, numRuns: 80 },
  );
});
