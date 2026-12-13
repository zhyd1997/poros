import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderRegistry,
  SearchEngine,
  analyzeSourceCorroboration,
  canonicalPostingUrl,
  deduplicateJobs,
} from "@workspace/core";

function makeJob(overrides = {}) {
  const provider = overrides.provider ?? "prov-a";
  const postingId = "postingId" in overrides ? overrides.postingId : "req-1";
  const url = overrides.url ?? "https://boards.greenhouse.io/acme/jobs/12345";
  return {
    title: overrides.title ?? "Senior TypeScript Engineer",
    company: "company" in overrides ? overrides.company : "Acme Inc.",
    excerpt:
      "excerpt" in overrides ? overrides.excerpt : "Build reliable systems",
    locations:
      "locations" in overrides ? overrides.locations : ["Berlin, Germany"],
    remoteEligible:
      "remoteEligible" in overrides ? overrides.remoteEligible : true,
    employmentTypes:
      "employmentTypes" in overrides
        ? overrides.employmentTypes
        : ["full-time"],
    salary: "salary" in overrides ? overrides.salary : null,
    requiredSkills:
      "requiredSkills" in overrides ? overrides.requiredSkills : ["TypeScript"],
    publishedAt:
      "publishedAt" in overrides
        ? overrides.publishedAt
        : "2026-12-09T12:00:00.000Z",
    updatedAt: "updatedAt" in overrides ? overrides.updatedAt : undefined,
    applicationUrl:
      "applicationUrl" in overrides ? overrides.applicationUrl : url,
    visaSponsorship:
      "visaSponsorship" in overrides ? overrides.visaSponsorship : null,
    timezones: "timezones" in overrides ? overrides.timezones : null,
    workingHourOverlap:
      "workingHourOverlap" in overrides
        ? overrides.workingHourOverlap
        : undefined,
    seniority: "seniority" in overrides ? overrides.seniority : "senior",
    language: "language" in overrides ? overrides.language : "en",
    geoRestrictions:
      "geoRestrictions" in overrides ? overrides.geoRestrictions : undefined,
    ...(overrides.fieldStates ? { fieldStates: overrides.fieldStates } : {}),
    ...(overrides.listingAvailability
      ? { listingAvailability: overrides.listingAvailability }
      : {}),
    sources: overrides.sources ?? [
      {
        provider,
        postingId,
        url,
        retrievedAt: "2026-12-10T12:00:00.000Z",
        evidence: overrides.evidence ?? [],
      },
    ],
  };
}

test("characterization: canonicalPostingUrl covers all supported ATS patterns, tracking params, functional params, and generic pages", () => {
  // Greenhouse US vs EU canonicalization (preserving region distinction)
  assert.equal(
    canonicalPostingUrl(
      "https://job-boards.greenhouse.io/acme/jobs/999?utm_source=x&gh_src=y#top",
    ),
    "https://boards.greenhouse.io/acme/jobs/999",
  );
  assert.equal(
    canonicalPostingUrl("https://job-boards.eu.greenhouse.io/acme/jobs/999/"),
    "https://boards.eu.greenhouse.io/acme/jobs/999",
  );

  // Lever /apply and Ashby /application stripping
  assert.equal(
    canonicalPostingUrl(
      "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc/apply?lever-origin=applied",
    ),
    "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-123456789abc/application?fbclid=1",
    ),
    "https://jobs.ashbyhq.com/acme/12345678-1234-1234-1234-123456789abc",
  );

  // Other ATS / community sources
  assert.equal(
    canonicalPostingUrl("https://jobs.smartrecruiters.com/Acme/743999123"),
    "https://jobs.smartrecruiters.com/Acme/743999123",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://acme.wd5.myworkdayjobs.com/en-US/Ext/job/Berlin/Role_R1/apply",
    ),
    "https://acme.wd5.myworkdayjobs.com/en-US/Ext/job/Berlin/Role_R1",
  );
  assert.equal(
    canonicalPostingUrl("https://apply.workable.com/acme/j/ABC12345/"),
    "https://apply.workable.com/acme/j/ABC12345",
  );
  assert.equal(
    canonicalPostingUrl("https://acme.recruitee.com/o/backend-engineer"),
    "https://acme.recruitee.com/o/backend-engineer",
  );
  assert.equal(
    canonicalPostingUrl("https://acme.teamtailor.com/jobs/1234-engineer"),
    "https://acme.teamtailor.com/jobs/1234-engineer",
  );
  assert.equal(
    canonicalPostingUrl("https://github.com/acme/jobs/issues/42"),
    "https://github.com/acme/jobs/issues/42",
  );
  assert.equal(
    canonicalPostingUrl(
      "https://news.ycombinator.com/item?id=123456&utm_medium=feed",
    ),
    "https://news.ycombinator.com/item?id=123456",
  );
  assert.equal(
    canonicalPostingUrl("https://www.v2ex.com/t/999999?p=2"),
    "https://v2ex.com/t/999999",
  );
  assert.equal(
    canonicalPostingUrl("https://www.eleduck.com/posts/abc123"),
    "https://eleduck.com/posts/abc123",
  );

  // Functional params preserved & sorted
  assert.equal(
    canonicalPostingUrl(
      "https://careers.example.com/jobs?z=2&utm_campaign=spring&gh_jid=555&a=1",
    ),
    "https://careers.example.com/jobs?a=1&gh_jid=555&z=2",
  );

  // Generic landing pages and invalid URLs return null
  assert.equal(canonicalPostingUrl("not-a-url"), null);
  assert.equal(canonicalPostingUrl("https://careers.example.com/jobs"), null);
  assert.equal(canonicalPostingUrl("https://careers.example.com/about"), null);
});

test("characterization: deduplicateJobs prevents ambiguous bridging across conflicting requisitions", () => {
  const urlA = "https://boards.greenhouse.io/acme/jobs/100";
  const urlB = "https://boards.greenhouse.io/acme/jobs/200";

  // Job 1 (provider X, req-1, urlA) and Job 2 (provider X, req-2, urlB) conflict on same provider different postingId.
  // Job 3 (provider Y) shares both urlA (applicationUrl) and urlB (source.url) — must NOT bridge Job 1 and Job 2.
  const job1 = makeJob({
    provider: "prov-x",
    postingId: "req-1",
    url: urlA,
    applicationUrl: urlA,
  });
  const job2 = makeJob({
    provider: "prov-x",
    postingId: "req-2",
    url: urlB,
    applicationUrl: urlB,
  });
  const bridge = makeJob({
    provider: "prov-y",
    postingId: "y-1",
    url: urlB,
    applicationUrl: urlA,
  });

  const merged = deduplicateJobs([job1, job2, bridge]);
  assert.equal(merged.length, 3);
});

test("characterization: deduplicateJobs reconciles confirmed vs inferred conflicts, company suffixes, salary, and corroboration", () => {
  const url = "https://boards.greenhouse.io/acme/jobs/555";
  const a = makeJob({
    provider: "ats",
    postingId: "555",
    company: "Acme Corp.",
    url,
    remoteEligible: true,
    salary: { min: 150000, max: null, currency: "USD", period: "year" },
    fieldStates: { remoteEligible: "confirmed", salary: "confirmed" },
  });
  const b = makeJob({
    provider: "index",
    postingId: "idx-9",
    company: "Acme",
    url,
    remoteEligible: false,
    salary: { min: null, max: 180000, currency: "USD", period: "year" },
    fieldStates: { remoteEligible: "inferred", salary: "confirmed" },
    listingAvailability: "closed",
  });

  const [merged] = deduplicateJobs(
    [a, b],
    Date.parse("2026-12-10T12:00:00.000Z"),
  );
  assert.equal(merged.company, "Acme Corp.");
  // Confirmed wins over disagreeing inferred, but state downgrades to inferred and preserves conflict evidence.
  assert.equal(merged.remoteEligible, true);
  assert.equal(merged.fieldStates.remoteEligible, "inferred");
  assert.ok(
    merged.sources.some((s) =>
      s.evidence.some(
        (e) => e.field === "remoteEligible" && e.status === "conflicting",
      ),
    ),
  );
  // Compatible partial salary ranges merge cleanly.
  assert.deepEqual(merged.salary, {
    min: 150000,
    max: 180000,
    currency: "USD",
    period: "year",
  });
  assert.equal(merged.listingAvailability, "closed");

  // Same canonical ATS URL across 2 providers is NOT independent origin corroboration.
  const corr = analyzeSourceCorroboration(merged);
  assert.equal(corr.uniqueProviders, 2);
  assert.equal(corr.uniqueOriginIdentities, 1);
  assert.equal(corr.hasIndependentCorroboration, false);
});

test("characterization: ranking augment vs replace modes and criterion disabling semantics remain identical", async () => {
  const registry = new ProviderRegistry();
  registry.register({
    id: "rank-src",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [
          makeJob({
            provider: "rank-src",
            postingId: "1",
            title: "Senior TypeScript Engineer",
            url: "https://boards.greenhouse.io/acme/jobs/1",
            requiredSkills: ["TypeScript", "Node"],
          }),
          makeJob({
            provider: "rank-src",
            postingId: "2",
            title: "Backend Engineer",
            url: "https://boards.greenhouse.io/acme/jobs/2",
            requiredSkills: ["Go"],
          }),
        ],
        nextCursor: null,
        usage: {
          requests: 1,
          retries: 0,
          modelInvocations: 0,
          inputTokens: null,
          outputTokens: null,
          reportedCost: null,
          estimatedCost: null,
        },
        errors: [],
      };
    },
  });

  const engine = new SearchEngine(registry);

  // In augment mode, disabling preferQueryRelevance also disables titleRelevance unless explicitly enabled.
  const aug = await engine.search(
    {
      query: "TypeScript",
      preferences: {
        mode: "augment",
        preferQueryRelevance: false,
      },
    },
    { providers: ["rank-src"] },
  );
  const augCriteria = aug.opportunities[0].contributions.map(
    (c) => c.criterion,
  );
  assert.ok(!augCriteria.includes("queryRelevance"));
  assert.ok(!augCriteria.includes("titleRelevance"));
  assert.ok(augCriteria.includes("evidenceQuality"));

  // In replace mode without custom weights, contributions omit weight and only requested criteria appear.
  const rep = await engine.search(
    {
      query: "TypeScript",
      preferences: {
        mode: "replace",
        skills: ["TypeScript", "Node"],
      },
    },
    { providers: ["rank-src"] },
  );
  assert.deepEqual(rep.opportunities[0].contributions, [
    { criterion: "skills", score: 1 },
  ]);
  assert.equal(rep.opportunities[0].score, 1);
  assert.equal(rep.opportunities[1].score, 0);
});
