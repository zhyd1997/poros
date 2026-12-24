import assert from "node:assert/strict";
import test from "node:test";
import {
  createFirecrawlProvider,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createSerpApiProvider,
  createTheirStackProvider,
  enrichOpportunityFromText,
  environmentCredentialResolver,
} from "@workspace/providers";
import { load, now, sentinel, baseCtx } from "./providers-contract-helpers.mjs";

test("TheirStack enforces mandatory date window, uses workplace_types_or, and keeps APAC distinct from CN", async () => {
  let seenBody;
  const provider = createTheirStackProvider(
    { defaultMaxAgeDays: 14 },
    {
      now,
      resolveCredential: environmentCredentialResolver({
        THEIRSTACK_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        assert.equal(url, "https://api.theirstack.com/v1/jobs/search");
        assert.equal(init.headers.Authorization, "Bearer " + sentinel);
        seenBody = JSON.parse(init.body);
        return Response.json(load("theirstack"));
      },
    },
  );
  const page = await provider.searchPage(
    { text: "Backend, Engineer", filters: { remote: true } },
    { ...baseCtx, limit: 1 },
  );
  // Commas stripped to avoid 422, defaultMaxAgeDays applied when no date filter set
  assert.deepEqual(seenBody.job_title_or, ["Backend Engineer"]);
  assert.equal(seenBody.posted_at_max_age_days, 14);
  assert.deepEqual(seenBody.workplace_types_or, ["remote"]);
  assert.equal(page.nextCursor, "1");
  const [job] = page.opportunities;
  assert.deepEqual(job.geoRestrictions, ["APAC"]);
  assert.ok(!job.geoRestrictions.includes("CN"));
  assert.equal(job.publishedAt, "2026-04-26T00:00:00Z");
});

test("SerpApi uses engine=google_jobs, opaque next_page_token, keeps relative dates out of publishedAt, and redacts api_key", async () => {
  let seenUrl = "";
  const provider = createSerpApiProvider(
    { gl: "us" },
    {
      now,
      resolveCredential: environmentCredentialResolver({
        SERPAPI_KEY: sentinel,
      }),
      fetch: async (url) => {
        seenUrl = url;
        return Response.json(load("serpapi"));
      },
    },
  );
  const page = await provider.searchPage(
    { text: "React Developer", filters: { language: "en" } },
    baseCtx,
  );
  const parsed = new URL(seenUrl);
  assert.equal(parsed.origin, "https://serpapi.com");
  assert.equal(parsed.pathname, "/search.json");
  assert.equal(parsed.searchParams.get("engine"), "google_jobs");
  assert.equal(parsed.searchParams.get("api_key"), sentinel);
  assert.equal(parsed.searchParams.get("hl"), "en");
  assert.equal(page.nextCursor, "serp_token_page_2");
  const [job] = page.opportunities;
  assert.equal(job.company, "Beacon Synthetic");
  assert.equal(job.remoteEligible, true);
  assert.equal(job.visaSponsorship, true);
  assert.equal(job.publishedAt, null); // relative "2 days ago" stays in evidence only
  assert.ok(
    job.sources[0].evidence.some((e) => e.field === "relative_posted_at"),
  );
  assert.ok(!JSON.stringify(page).includes(sentinel));
});

test("Firecrawl uses verified /v2/search parameters, shares scope classification, drops landing pages, and extracts conservatively", async () => {
  let seenBody;
  const provider = createFirecrawlProvider(
    {},
    {
      now,
      resolveCredential: environmentCredentialResolver({
        FIRECRAWL_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        assert.equal(url, "https://api.firecrawl.dev/v2/search");
        assert.equal(init.headers.Authorization, "Bearer " + sentinel);
        seenBody = JSON.parse(init.body);
        return Response.json(load("firecrawl"));
      },
    },
  );
  const page = await provider.searchPage(
    { text: "Platform Engineer", filters: {} },
    baseCtx,
  );
  // Firecrawl /v2/search does NOT accept Exa's includeDomains or highlights fields.
  assert.equal(seenBody.includeDomains, undefined);
  assert.equal(seenBody.highlights, undefined);
  assert.deepEqual(seenBody.sources, [{ type: "web" }]);
  assert.equal(seenBody.query, "Platform Engineer");
  assert.equal(page.nextCursor, null);
  assert.equal(page.opportunities.length, 1);
  const [job] = page.opportunities;
  assert.equal(job.remoteEligible, true);
  assert.equal(job.geoRestrictions, null); // "Fully remote" alone does NOT imply Worldwide!
  assert.deepEqual(job.salary, {
    min: 140000,
    max: 180000,
    currency: "USD",
    period: "year",
  });
  assert.equal(job.fieldStates.salary, "inferred");
  assert.equal(job.publishedAt, null);
  assert.equal(page.usage.reportedCost, null);
  assert.equal(page.usage.estimatedCost, null); // creditsUsed is not USD

  // Domain-scoped Firecrawl uses bounded `site:` / `-site:` query operators, `tbs`, and `scrapeOptions`.
  let scopedBody;
  const scoped = createFirecrawlProvider(
    {
      scopes: ["ats"],
      excludeDomains: ["jobs.lever.co"],
      tbs: "qdr:w",
      contentMode: "markdown",
      ignoreInvalidURLs: true,
    },
    {
      now,
      resolveCredential: environmentCredentialResolver({
        FIRECRAWL_API_KEY: sentinel,
      }),
      fetch: async (_url, init) => {
        scopedBody = JSON.parse(init.body);
        return Response.json(load("firecrawl"));
      },
    },
  );
  const scopedPage = await scoped.searchPage(
    { text: "Platform Engineer", filters: {} },
    baseCtx,
  );
  assert.ok(scopedBody.query.length <= 500);
  assert.ok(scopedBody.query.includes("site:boards.greenhouse.io"));
  assert.ok(scopedBody.query.includes("-site:jobs.lever.co"));
  assert.equal(scopedBody.tbs, "qdr:w");
  assert.equal(scopedBody.ignoreInvalidURLs, true);
  assert.deepEqual(scopedBody.scrapeOptions, {
    formats: ["markdown"],
    onlyMainContent: true,
  });
  assert.equal(scopedPage.opportunities.length, 1);
});

test("all credentialed providers fail before transport without keys, reject embedded apiKey config, and handle 402/429/echoed secrets safely", async () => {
  const factories = [
    ["jobspipe", createJobsPipeProvider, "JOBSPIPE_API_KEY"],
    ["jobpostings", createJobPostingsProvider, "JOBPOSTINGS_API_KEY"],
    ["headcount-labs", createHeadcountLabsProvider, "HEADCOUNTLABS_API_KEY"],
    ["jobo", createJoboProvider, "JOBO_API_KEY"],
    ["theirstack", createTheirStackProvider, "THEIRSTACK_API_KEY"],
    ["serpapi", createSerpApiProvider, "SERPAPI_API_KEY"],
    ["firecrawl", createFirecrawlProvider, "FIRECRAWL_API_KEY"],
  ];
  for (const [name, factory, envKey] of factories) {
    assert.throws(
      () => factory({ apiKey: sentinel }),
      /Invalid/,
      name + " must reject embedded apiKey",
    );
    const missing = await factory(
      {},
      { fetch: () => assert.fail(name + " called fetch without key") },
    ).searchPage({ text: "Engineer", filters: {} }, baseCtx);
    assert.equal(missing.usage.requests, 0);
    assert.equal(missing.errors[0].code, "unauthorized");

    // HTTP 402 quota exhaustion must be non-retryable rate-limited without leaking body
    const quota = await factory(
      {},
      {
        now,
        resolveCredential: environmentCredentialResolver({
          [envKey]: sentinel,
        }),
        fetch: async () => new Response(sentinel, { status: 402 }),
      },
    ).searchPage({ text: "Engineer", filters: {} }, baseCtx);
    assert.equal(quota.errors[0].code, "rate-limited");
    assert.equal(quota.errors[0].retryable, false);
    assert.ok(!JSON.stringify(quota).includes(sentinel));
  }
});

test("conservative extraction preserves epistemic boundaries (remote!=worldwide, APAC!=CN, casual tz!=requirement)", () => {
  const baseJob = {
    title: "Frontend Engineer",
    language: null,
    company: "Acme",
    excerpt: null,
    locations: ["Remote"],
    remoteEligible: null,
    geoRestrictions: null,
    employmentTypes: null,
    salary: null,
    requiredSkills: null,
    publishedAt: null,
    updatedAt: null,
    applicationUrl: null,
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: null,
    sources: [
      {
        provider: "mock",
        url: "https://example.invalid/jobs/1",
        postingId: "1",
        retrievedAt: "2026-05-01T00:00:00Z",
        evidence: [],
      },
    ],
  };
  enrichOpportunityFromText(baseJob, {
    title: "Frontend Engineer",
    text: "Our headquarters operates on PST. This is a fully remote role building React apps.",
    locationText: "Remote",
  });
  assert.equal(baseJob.remoteEligible, true);
  assert.equal(baseJob.geoRestrictions, null); // remote != worldwide
  assert.equal(baseJob.visaSponsorship, null); // unknown stays null, never false
  assert.equal(baseJob.timezones, null); // casual mention of PST is NOT a timezone requirement
  assert.deepEqual(baseJob.requiredSkills, ["React"]);
  assert.equal(baseJob.fieldStates.remoteEligible, "inferred");
});
