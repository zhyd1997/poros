import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeSourceCorroboration,
  canonicalPostingUrl,
  jobOpportunitySchema,
} from "@workspace/core";

test("canonicalPostingUrl preserves functional params, strips tracking params, and rejects generic landing pages", () => {
  assert.equal(
    canonicalPostingUrl(
      "https://job-boards.greenhouse.io/acme/jobs/42?utm_source=x&gh_src=y",
    ),
    "https://boards.greenhouse.io/acme/jobs/42",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://boards.eu.greenhouse.io/acme/jobs/42?utm_medium=web",
    ),
    "https://boards.eu.greenhouse.io/acme/jobs/42",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://news.ycombinator.com/item?id=12345&utm_source=rss",
    ),
    "https://news.ycombinator.com/item?id=12345",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://careers.acme.com/jobs/eng?req=R-42&utm_campaign=q2",
    ),
    "https://careers.acme.com/jobs/eng?req=R-42",
  );
  assert.equal(
    canonicalPostingUrl("https://www.v2ex.com/t/999999?p=2"),
    "https://v2ex.com/t/999999",
  );
  assert.equal(canonicalPostingUrl("https://acme.com/careers"), null);
  assert.equal(canonicalPostingUrl("https://acme.com/jobs/apply"), null);
});

test("analyzeSourceCorroboration distinguishes repeated variants and same-URL retrieval from independent corroboration", () => {
  const base = jobOpportunitySchema.parse({
    title: "Engineer",
    company: "Acme",
    excerpt: null,
    locations: null,
    remoteEligible: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    seniority: null,
    sources: [
      {
        provider: "exa",
        url: "https://boards.greenhouse.io/acme/jobs/42",
        postingId: "gh-42",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
      {
        provider: "exa",
        url: "https://boards.greenhouse.io/acme/jobs/42?utm_source=v2",
        postingId: "gh-42",
        retrievedAt: "2026-06-01T00:01:00Z",
        evidence: [],
      },
    ],
  });
  const repeated = analyzeSourceCorroboration(base);
  assert.equal(repeated.uniqueProviders, 1);
  assert.equal(repeated.repeatedObservations, 1);
  assert.equal(repeated.hasIndependentCorroboration, false);

  const sameAtsTwoSearchEngines = analyzeSourceCorroboration({
    ...base,
    sources: [
      base.sources[0],
      {
        provider: "firecrawl",
        url: "https://job-boards.greenhouse.io/acme/jobs/42",
        postingId: "fc-42",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
  assert.equal(sameAtsTwoSearchEngines.uniqueProviders, 2);
  assert.equal(sameAtsTwoSearchEngines.uniqueOriginIdentities, 1);
  assert.equal(sameAtsTwoSearchEngines.hasIndependentCorroboration, false);

  const independent = analyzeSourceCorroboration({
    ...base,
    sources: [
      base.sources[0],
      {
        provider: "jobo",
        url: "https://connect.jobo.world/jobs/acme-42",
        postingId: "jobo-42",
        retrievedAt: "2026-06-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
  assert.equal(independent.uniqueProviders, 2);
  assert.equal(independent.uniqueOriginIdentities, 2);
  assert.equal(independent.hasIndependentCorroboration, true);
});

test("ATS URL canonicalization regression covers Greenhouse, Lever, Ashby, Workday, SmartRecruiters, Workable, Recruitee, and Teamtailor", () => {
  assert.equal(
    canonicalPostingUrl(
      "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply?lever-origin=applied",
    ),
    "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-123456789abc/application?utm_source=x",
    ),
    "https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-123456789abc",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/London/Engineer_R123/apply",
    ),
    "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/London/Engineer_R123",
  );
  assert.equal(
    canonicalPostingUrl("https://jobs.smartrecruiters.com/Acme/743999123456"),
    "https://jobs.smartrecruiters.com/Acme/743999123456",
  );
  assert.equal(
    canonicalPostingUrl("https://apply.workable.com/acme/j/ABC123DEF0/"),
    "https://apply.workable.com/acme/j/ABC123DEF0",
  );
  assert.equal(
    canonicalPostingUrl("https://acme.recruitee.com/o/senior-engineer"),
    "https://acme.recruitee.com/o/senior-engineer",
  );
  assert.equal(
    canonicalPostingUrl("https://acme.teamtailor.com/jobs/123456-engineer"),
    "https://acme.teamtailor.com/jobs/123456-engineer",
  );
});

test("temporal helpers preserve date-only intervals and relative phrases against fixed referenceTime", async () => {
  const {
    createDateOnlyPublicationWindow,
    deriveRelativeTemporalWindow,
    evaluatePublicationWindow,
  } = await import("@workspace/core");

  const ref = Date.parse("2026-06-02T12:00:00Z");
  const dateWin = createDateOnlyPublicationWindow("2026-05-31");
  assert.deepEqual(dateWin, {
    precision: "date-only",
    earliest: "2026-05-31T00:00:00Z",
    latest: "2026-05-31T23:59:59.999Z",
    originalText: "2026-05-31",
  });
  // 48h window from 2026-06-02T12:00:00Z starts at 2026-05-31T12:00:00Z -> overlaps 2026-05-31 partially -> unknown!
  assert.equal(
    evaluatePublicationWindow(
      dateWin,
      "confirmed",
      Date.parse("2026-05-31T12:00:00Z"),
      null,
    ),
    "unknown",
  );
  // Fully inside window (2026-06-01 >= 2026-05-31T12:00:00Z) -> confirmed-match!
  assert.equal(
    evaluatePublicationWindow(
      createDateOnlyPublicationWindow("2026-06-01"),
      "confirmed",
      Date.parse("2026-05-31T12:00:00Z"),
      null,
    ),
    "confirmed-match",
  );
  // Fully before window (2026-05-30 < 2026-05-31T12:00:00Z) -> confirmed-mismatch!
  assert.equal(
    evaluatePublicationWindow(
      createDateOnlyPublicationWindow("2026-05-30"),
      "confirmed",
      Date.parse("2026-05-31T12:00:00Z"),
      null,
    ),
    "confirmed-mismatch",
  );

  // Relative phrases derived strictly against fixed ref:
  const rel14h = deriveRelativeTemporalWindow("14 hours ago", ref);
  assert.equal(rel14h.precision, "relative");
  assert.equal(
    evaluatePublicationWindow(rel14h, "inferred", ref - 24 * 3600_000, null),
    "inferred-match",
  );
  const rel30plus = deriveRelativeTemporalWindow("30+ days ago", ref);
  assert.equal(rel30plus.precision, "approximate");
  assert.equal(rel30plus.earliest, null);
  assert.equal(
    evaluatePublicationWindow(rel30plus, "inferred", ref - 7 * 86400_000, null),
    "inferred-mismatch",
  );
  const relZh = deriveRelativeTemporalWindow("6小时前", ref);
  assert.equal(relZh.precision, "relative");
  const relInvalid = deriveRelativeTemporalWindow("sometime last spring", ref);
  assert.equal(relInvalid.precision, "unknown");
  assert.equal(createDateOnlyPublicationWindow("not-a-date"), null);
});
