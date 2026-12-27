import { makeReqJob, partition } from "./requisition-deduplication-helpers.mjs";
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

test("PBT overlapping posting, URL and requisition groups preserve membership and isolate hard conflicts", () => {
  const spec = fc.record({
    provider: fc.constantFrom("a", "b", "c"),
    postingId: fc.constantFrom("1", "2", null),
    employerRequisitionId: fc.constantFrom("R-01", "R-1", "R.01", undefined),
    company: fc.constantFrom("Acme", "Acme", "Globex", null),
    state: fc.constantFrom(
      "confirmed",
      "confirmed",
      "unknown",
      "inferred",
      "conflicting",
    ),
    application: fc.integer({ min: 1, max: 4 }),
    origin: fc.integer({ min: 1, max: 4 }),
    locations: fc.constantFrom(["London"], ["London, UK"], ["Paris"], null),
    title: fc.constantFrom("Engineer", "Engineer", "Developer"),
    order: fc.integer(),
  });
  assertSyncProperty(
    fc.property(fc.array(spec, { minLength: 3, maxLength: 9 }), (rows) => {
      const jobs = rows.map((r, i) =>
        makeReqJob({
          ...r,
          fieldStates: { company: r.company ? r.state : "unknown" },
          applicationUrl: "https://example.test/jobs/" + r.application,
          url: "https://example.test/jobs/" + r.origin + "?utm_source=" + i,
          evidence: [{ field: "original", excerpt: String(i) }],
        }),
      );
      const once = deduplicateJobs(jobs, REF_MS);
      const shuffled = rows
        .map((r, i) => ({ order: r.order, job: jobs[i] }))
        .sort((a, b) => a.order - b.order);
      assert.deepEqual(
        partition(
          deduplicateJobs(
            shuffled.map((r) => r.job),
            REF_MS,
          ),
        ),
        partition(once),
      );
      assert.ok(once.length <= jobs.length);
      assert.deepEqual(
        once.flatMap((j) => j.sources.map((s) => s.url)).sort(),
        jobs.map((j) => j.sources[0].url).sort(),
      );
      for (const job of once) {
        const postings = new Map();
        const reqs = new Set();
        for (const s of job.sources) {
          assert.equal(
            s.evidence[0].excerpt,
            new URL(s.url).searchParams.get("utm_source"),
          );
          if (s.employerRequisitionId) reqs.add(s.employerRequisitionId);
          if (s.postingId !== null) {
            if (postings.has(s.provider))
              assert.equal(postings.get(s.provider), s.postingId);
            postings.set(s.provider, s.postingId);
          }
        }
        assert.ok(reqs.size <= 1);
      }
      assert.deepEqual(
        deduplicateJobs(JSON.parse(JSON.stringify(once)), REF_MS),
        once,
      );
    }),
    { seedOffset: 205, numRuns: 150 },
  );
});

test("PBT leading zeros and punctuation distinguish otherwise compatible provider pairs", () => {
  assertSyncProperty(
    fc.property(
      fc.integer({ min: 1, max: 99999 }),
      fc.constantFrom("-", "/", ".", "_"),
      fc.integer({ min: 1, max: 5 }),
      (number, separator, width) => {
        const padded = "0".repeat(width) + number;
        const records = [
          "R" + separator + padded,
          "R" + separator + number,
          "R" + padded,
        ].map((employerRequisitionId, i) =>
          makeReqJob({
            provider: "feed-" + i,
            postingId: String(i),
            employerRequisitionId,
            url: "https://feed.test/jobs/" + i,
            applicationUrl: null,
          }),
        );
        assert.deepEqual(
          partition(deduplicateJobs(records, REF_MS)),
          partition(records),
        );
      },
    ),
    { seedOffset: 206, numRuns: 50 },
  );
});

test("PBT generic links preserve posting partitions across independent serialized batches", () => {
  const observation = fc.record({
    provider: fc.constantFrom("a", "b", "c"),
    posting: fc.integer({ min: 1, max: 4 }),
    genericSource: fc.boolean(),
    anonymous: fc.boolean(),
    batch: fc.integer({ min: 0, max: 2 }),
    order: fc.integer(),
  });
  assertSyncProperty(
    fc.property(
      fc.array(observation, { minLength: 3, maxLength: 10 }),
      (rows) => {
        const expected = new Map();
        const batches = [[], [], []];
        const jobs = rows.map((row, index) => {
          const label = String(index);
          const id = String(row.posting);
          if (!expected.has(id)) expected.set(id, []);
          expected.get(id).push(label);
          const generic = "https://acme.example/careers?ref=" + label;
          const url =
            "https://acme.example/jobs/" + id + "?utm_source=" + label;
          const job = makeReqJob({
            provider: row.provider,
            postingId: row.anonymous ? null : id,
            url: row.genericSource ? generic : url,
            applicationUrl: row.genericSource ? url : generic,
            evidence: [{ field: "original", excerpt: label }],
          });
          batches[row.batch].push(job);
          return job;
        });
        function verify(input) {
          const output = deduplicateJobs(input, REF_MS);
          assert.deepEqual(
            output
              .map((j) => j.sources.map((s) => s.evidence[0].excerpt).sort())
              .sort(),
            [...expected.values()].sort(),
          );
          assert.deepEqual(
            deduplicateJobs(JSON.parse(JSON.stringify(output)), REF_MS),
            output,
          );
          for (const job of output) {
            const ids = job.sources
              .map((s) => s.postingId)
              .filter((id) => id !== null);
            assert.ok(new Set(ids).size <= 1);
          }
        }
        verify(jobs);
        verify(
          jobs
            .map((job, i) => ({ job, order: rows[i].order }))
            .sort((a, b) => a.order - b.order)
            .map((r) => r.job),
        );
        const processed = batches.flatMap((batch) =>
          deduplicateJobs(batch, REF_MS),
        );
        verify(JSON.parse(JSON.stringify(processed)).reverse());
      },
    ),
    { seedOffset: 207, numRuns: 75 },
  );
});
