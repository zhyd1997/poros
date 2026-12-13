import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { canonicalPostingUrl, deduplicateJobs } from "@workspace/core";
import {
  arbFunctionalParam,
  arbParamValue,
  arbTrackingParam,
  assertSyncProperty,
  makeSyntheticJob,
} from "./pbt-helpers.mjs";

const REF_MS = Date.parse("2026-12-10T12:00:00.000Z");

const arbAtsBaseUrl = fc.oneof(
  fc
    .tuple(
      fc.constantFrom("boards.greenhouse.io", "job-boards.greenhouse.io"),
      fc.stringMatching(/^[a-z0-9-]{2,10}$/),
      fc.integer({ min: 100, max: 999999 }),
    )
    .map(([host, org, id]) => `https://${host}/${org}/jobs/${id}`),
  fc
    .tuple(
      fc.stringMatching(/^[a-z0-9-]{2,10}$/),
      fc.uuid(),
      fc.constantFrom("", "/apply"),
    )
    .map(
      ([org, uuid, suffix]) => `https://jobs.lever.co/${org}/${uuid}${suffix}`,
    ),
  fc
    .tuple(
      fc.stringMatching(/^[a-z0-9-]{2,10}$/),
      fc.uuid(),
      fc.constantFrom("", "/application"),
    )
    .map(
      ([org, uuid, suffix]) =>
        `https://jobs.ashbyhq.com/${org}/${uuid}${suffix}`,
    ),
  fc
    .tuple(
      fc.stringMatching(/^[a-z0-9-]{2,10}$/),
      fc.integer({ min: 1, max: 99999 }),
    )
    .map(([org, id]) => `https://careers.${org}.example/jobs/${id}`),
);

test("PBT canonicalPostingUrl: idempotent, strips tracking params, and preserves functional query parameters", () => {
  const arbUrlWithParams = fc.record({
    baseUrl: arbAtsBaseUrl,
    tracking: fc.array(fc.tuple(arbTrackingParam, arbParamValue), {
      minLength: 0,
      maxLength: 4,
    }),
    functional: fc.array(fc.tuple(arbFunctionalParam, arbParamValue), {
      minLength: 0,
      maxLength: 3,
    }),
    hash: fc.option(fc.stringMatching(/^[a-z0-9-]{1,8}$/), { nil: null }),
  });

  assertSyncProperty(
    fc.property(arbUrlWithParams, ({ baseUrl, tracking, functional, hash }) => {
      const url = new URL(baseUrl);
      const expectedFunctional = new Map();
      for (const [k, v] of functional) {
        url.searchParams.set(k, v);
        expectedFunctional.set(k, v);
      }
      for (const [k, v] of tracking) {
        url.searchParams.append(k, v);
      }
      if (hash) url.hash = hash;

      const canonical = canonicalPostingUrl(url.href);
      assert.ok(canonical !== null, `Expected canonical URL for ${url.href}`);

      // Idempotence: canonicalPostingUrl(canonicalPostingUrl(u)) === canonicalPostingUrl(u)
      assert.equal(canonicalPostingUrl(canonical), canonical);

      const parsed = new URL(canonical);
      assert.equal(parsed.hash, "", "Hash fragment must be stripped");

      // Tracking params removed.
      for (const [k] of tracking) {
        assert.equal(
          parsed.searchParams.has(k),
          false,
          `Tracking param "${k}" should have been stripped from ${canonical}`,
        );
      }
      // Functional params preserved.
      for (const [k, v] of expectedFunctional) {
        assert.equal(
          parsed.searchParams.get(k),
          v,
          `Functional param "${k}" must be preserved in ${canonical}`,
        );
      }
    }),
    { seedOffset: 201, numRuns: 100 },
  );
});

test("PBT deduplication: idempotence, non-expansion, evidence preservation, and deterministic fixed-order output", () => {
  const arbJobSpec = fc.record({
    provider: fc.constantFrom("prov-a", "prov-b", "prov-c"),
    reqGroup: fc.integer({ min: 1, max: 4 }),
    titleIdx: fc.integer({ min: 1, max: 3 }),
    companyIdx: fc.integer({ min: 1, max: 2 }),
    location: fc.constantFrom(
      "Berlin, Germany",
      "Germany",
      "Tokyo, Japan",
      "Remote",
    ),
    remote: fc.option(fc.boolean(), { nil: null }),
    skill: fc.constantFrom("TypeScript", "Go", "Rust", "Python"),
    evidenceNote: fc.stringMatching(/^ev-[a-z0-9]{2,8}$/),
    addTrackingParam: fc.boolean(),
  });

  assertSyncProperty(
    fc.property(
      fc.array(arbJobSpec, { minLength: 0, maxLength: 14 }),
      (specs) => {
        const jobs = specs.map((s, idx) => {
          const baseUrl = `https://boards.greenhouse.io/org${s.companyIdx}/jobs/${s.reqGroup}`;
          const url = s.addTrackingParam
            ? `${baseUrl}?utm_source=feed${idx}&gh_src=ref`
            : baseUrl;
          return makeSyntheticJob(
            s.provider,
            `req-${s.reqGroup}-t${s.titleIdx}`,
            {
              title: `Engineer Role ${s.titleIdx}`,
              company: s.companyIdx === 1 ? "Acme Inc." : "Globex Corp",
              locations: [s.location],
              remoteEligible: s.remote,
              requiredSkills: [s.skill],
              url,
              applicationUrl: url,
              evidence: [
                {
                  field: "title",
                  excerpt: s.evidenceNote,
                  status: "confirmed",
                },
              ],
            },
          );
        });

        const once = deduplicateJobs(jobs, REF_MS);
        const twice = deduplicateJobs(once, REF_MS);
        const repeated = deduplicateJobs(jobs, REF_MS);

        // Non-expansion: deduplication never increases job count.
        assert.ok(once.length <= jobs.length);

        // Idempotence: running deduplication a second time produces identical output.
        assert.deepEqual(twice, once);

        // Determinism for identical input order.
        assert.deepEqual(repeated, once);

        // Evidence preservation: every original evidence excerpt survives in at least one output job.
        const survivingExcerpts = new Set(
          once.flatMap((j) =>
            j.sources.flatMap((src) => src.evidence.map((e) => e.excerpt)),
          ),
        );
        for (const s of specs) {
          assert.ok(
            survivingExcerpts.has(s.evidenceNote),
            `Evidence "${s.evidenceNote}" must not be silently dropped`,
          );
        }
      },
    ),
    { seedOffset: 202, numRuns: 80 },
  );
});

test("PBT deduplication: unrelated or incompatible-region/requisition jobs never merge, while compatible duplicates always merge", () => {
  const arbDistinctPair = fc.record({
    idA: fc.integer({ min: 1000, max: 4999 }),
    idB: fc.integer({ min: 5000, max: 9999 }),
    trackingSuffix: arbParamValue,
    regionA: fc.constantFrom("Berlin, Germany", "London, UK"),
    regionB: fc.constantFrom("Tokyo, Japan", "Sydney, Australia"),
  });

  assertSyncProperty(
    fc.property(
      arbDistinctPair,
      ({ idA, idB, trackingSuffix, regionA, regionB }) => {
        // 1. Compatible duplicates across two providers sharing canonical URL MUST merge.
        const dup1 = makeSyntheticJob("ats", String(idA), {
          title: "Principal Systems Engineer",
          company: "Acme Inc.",
          locations: [regionA],
          url: `https://boards.greenhouse.io/acme/jobs/${idA}`,
        });
        const dup2 = makeSyntheticJob("index", `idx-${idA}`, {
          title: "Principal Systems Engineer",
          company: "Acme",
          locations: [regionA],
          url: `https://job-boards.greenhouse.io/acme/jobs/${idA}?utm_source=${trackingSuffix}`,
        });
        const mergedDup = deduplicateJobs([dup1, dup2], REF_MS);
        assert.equal(mergedDup.length, 1);
        assert.equal(mergedDup[0].sources.length, 2);

        // 2. Distinct requisitions from the same provider MUST NOT merge even if titles match.
        const req1 = makeSyntheticJob("ats", String(idA), {
          title: "Staff Engineer",
          company: "Acme",
          locations: [regionA],
          url: `https://boards.greenhouse.io/acme/jobs/${idA}`,
        });
        const req2 = makeSyntheticJob("ats", String(idB), {
          title: "Staff Engineer",
          company: "Acme",
          locations: [regionA],
          url: `https://boards.greenhouse.io/acme/jobs/${idB}`,
        });
        assert.equal(deduplicateJobs([req1, req2], REF_MS).length, 2);

        // 3. Jobs with incompatible locations MUST NOT merge across different providers even if URL matches.
        const geo1 = makeSyntheticJob("prov-1", `p1-${idA}`, {
          title: "Staff Engineer",
          company: "Acme",
          locations: [regionA],
          url: `https://boards.greenhouse.io/acme/jobs/${idA}`,
        });
        const geo2 = makeSyntheticJob("prov-2", `p2-${idA}`, {
          title: "Staff Engineer",
          company: "Acme",
          locations: [regionB],
          url: `https://boards.greenhouse.io/acme/jobs/${idA}`,
        });
        assert.equal(deduplicateJobs([geo1, geo2], REF_MS).length, 2);
      },
    ),
    { seedOffset: 203, numRuns: 80 },
  );
});
