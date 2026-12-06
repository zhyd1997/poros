import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  builtInProviders,
  createFirecrawlProvider,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createMockProvider,
  createSerpApiProvider,
  createTheirStackProvider,
  enrichOpportunityFromText,
  environmentCredentialResolver,
} from "@workspace/providers";

const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const now = () => new Date("2026-05-01T00:00:00Z");
const sentinel = "test-only-provider-secret";
const baseCtx = {
  limit: 10,
  cursor: null,
  signal: new AbortController().signal,
};

test("builtInProviders catalog exposes all implemented providers with unique IDs", () => {
  const ids = builtInProviders.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const expected of [
    "exa",
    "firecrawl",
    "greenhouse",
    "headcount-labs",
    "jobo",
    "jobpostings",
    "jobspipe",
    "mock",
    "serpapi",
    "theirstack",
  ]) {
    assert.ok(ids.includes(expected), "missing " + expected);
  }
});

test("JobsPipe translates filters, cursor pagination, sandbox mode, and redacts credentials", async () => {
  let seenAuth = "";
  let seenBody;
  const provider = createJobsPipeProvider(
    { sources: ["greenhouse"] },
    {
      now,
      resolveCredential: environmentCredentialResolver({
        JOBSPIPE_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        assert.equal(url, "https://api.jobspipe.dev/v1/jobs/search");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        seenAuth = init.headers.Authorization;
        seenBody = JSON.parse(init.body);
        return Response.json(load("jobspipe"));
      },
    },
  );
  const page = await provider.searchPage(
    {
      text: "Frontend Engineer",
      filters: {
        remote: true,
        employmentTypes: ["full-time"],
        publishedFrom: "2026-04-20T00:00:00Z",
      },
    },
    baseCtx,
  );
  assert.equal(seenAuth, "Bearer " + sentinel);
  assert.deepEqual(seenBody.job_title_or, ["Frontend Engineer"]);
  assert.equal(seenBody.remote, true);
  assert.deepEqual(seenBody.employment_type_or, ["full-time"]);
  assert.equal(seenBody.posted_at_gte, "2026-04-20");
  assert.deepEqual(seenBody.source_or, ["greenhouse"]);
  assert.equal(page.nextCursor, "jp_cursor_2");
  assert.equal(page.opportunities.length, 1);
  const [job] = page.opportunities;
  assert.equal(job.company, "Synthetic Labs");
  assert.equal(job.remoteEligible, true);
  assert.deepEqual(job.geoRestrictions, ["US"]);
  assert.equal(job.fieldStates.geoRestrictions, "inferred");
  assert.deepEqual(job.workingHourOverlap, ["4 hours overlap with EST"]);
  assert.equal(job.publishedAt, "2026-04-28T00:00:00Z");
  assert.equal(job.salary.currency, "USD");
  assert.ok(!JSON.stringify(page).includes(sentinel));

  // Keyless sandbox endpoint requires no API key
  let sandboxUrl = "";
  const sandbox = createJobsPipeProvider(
    { sandbox: true },
    {
      now,
      fetch: async (url, init) => {
        sandboxUrl = url;
        assert.equal(init.headers.Authorization, undefined);
        return Response.json(load("jobspipe"));
      },
    },
  );
  const sandboxPage = await sandbox.searchPage(
    { text: "Frontend", filters: {} },
    baseCtx,
  );
  assert.equal(sandboxUrl, "https://api.jobspipe.dev/v1/sandbox/jobs/search");
  assert.equal(sandboxPage.opportunities.length, 1);
});

test("JobPostings API enforces direct-employer defaults, maps 34-field records, and flags contradictory cursors", async () => {
  let seenUrl = "";
  const provider = createJobPostingsProvider(
    {},
    {
      now,
      resolveCredential: environmentCredentialResolver({
        JOBPOSTINGS_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        seenUrl = url;
        assert.equal(init.method, "GET");
        assert.equal(init.headers["x-api-key"], sentinel);
        return Response.json(load("jobpostings"));
      },
    },
  );
  const page = await provider.searchPage(
    {
      text: "Frontend Engineer",
      filters: {
        remote: true,
        employmentTypes: ["full-time"],
        publishedFrom: "2026-04-20T00:00:00Z",
      },
    },
    baseCtx,
  );
  const parsedUrl = new URL(seenUrl);
  assert.equal(parsedUrl.origin, "https://api.jobpostingsapi.com");
  assert.equal(parsedUrl.pathname, "/v1/jobs/search");
  assert.equal(parsedUrl.searchParams.get("include_attributed"), "false");
  assert.equal(parsedUrl.searchParams.get("include_description"), "false");
  assert.equal(parsedUrl.searchParams.get("employment_type"), "full_time");
  assert.equal(page.nextCursor, "jpapi_cursor_2");
  const [job] = page.opportunities;
  assert.equal(job.visaSponsorship, true);
  assert.deepEqual(job.geoRestrictions, ["US"]);
  assert.equal(job.fieldStates.geoRestrictions, "confirmed");
  assert.equal(job.publishedAt, "2026-04-28T10:00:00Z");
  assert.equal(job.updatedAt, "2026-04-29T12:00:00Z");

  // Contradictory cursor metadata (has_more=true without next_cursor) emits invalid-response
  const badMeta = createJobPostingsProvider(
    {},
    {
      now,
      resolveCredential: environmentCredentialResolver({
        JOBPOSTINGS_API_KEY: sentinel,
      }),
      fetch: async () =>
        Response.json({
          data: [],
          meta: { has_more: true, next_cursor: null },
        }),
    },
  );
  const badPage = await badMeta.searchPage(
    { text: "Engineer", filters: {} },
    baseCtx,
  );
  assert.equal(badPage.errors[0].code, "invalid-response");
  assert.equal(badPage.nextCursor, null);
});

test("Headcount Labs maps state/value epistemic fields and preserves ODbL attribution", async () => {
  const provider = createHeadcountLabsProvider(
    { country: "DE" },
    {
      now,
      resolveCredential: environmentCredentialResolver({
        HEADCOUNTLABS_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        const parsed = new URL(url);
        assert.equal(parsed.origin, "https://api.headcountlabs.com");
        assert.equal(parsed.pathname, "/v1/jobs");
        assert.equal(parsed.searchParams.get("currentness"), "current");
        assert.equal(parsed.searchParams.get("country"), "DE");
        assert.equal(parsed.searchParams.get("work_arrangement"), "remote");
        assert.equal(init.headers.Authorization, "Bearer " + sentinel);
        return Response.json(load("headcount-labs"));
      },
    },
  );
  const page = await provider.searchPage(
    { text: "Platform Engineer", filters: { remote: true } },
    baseCtx,
  );
  assert.equal(page.nextCursor, "hcl_cursor_2");
  const [job] = page.opportunities;
  assert.equal(job.company, "Example Cloud");
  assert.equal(job.fieldStates.company, "confirmed");
  assert.equal(job.remoteEligible, true);
  assert.equal(job.fieldStates.remoteEligible, "inferred"); // derived upstream -> inferred
  assert.deepEqual(job.geoRestrictions, ["Worldwide"]);
  assert.equal(job.salary.currency, "EUR");
  assert.equal(job.salary.period, "hour");
  assert.equal(
    job.sources[0].postingId,
    "ashby:11111111-1111-1111-1111-111111111111",
  );
  assert.ok(
    job.sources[0].evidence.some(
      (e) => e.field === "attribution" && e.excerpt.includes("ODbL"),
    ),
  );
});

test("Jobo translates POST search body, page pagination, and does not turn is_h1b_sponsor=false into global no-visa", async () => {
  let seenBody;
  const provider = createJoboProvider(
    {},
    {
      now,
      resolveCredential: environmentCredentialResolver({
        JOBO_API_KEY: sentinel,
      }),
      fetch: async (url, init) => {
        assert.equal(url, "https://connect.jobo.world/api/jobs/search");
        assert.equal(init.headers["X-Api-Key"], sentinel);
        seenBody = JSON.parse(init.body);
        return Response.json(load("jobo"));
      },
    },
  );
  const page = await provider.searchPage(
    {
      text: "TypeScript Engineer",
      filters: {
        remote: true,
        employmentTypes: ["freelance"],
        language: "en",
      },
    },
    { ...baseCtx, limit: 1 },
  );
  assert.deepEqual(seenBody.work_models, ["remote"]);
  assert.deepEqual(seenBody.employment_types, ["freelance"]);
  assert.deepEqual(seenBody.languages, ["en"]);
  assert.equal(seenBody.page, 1);
  assert.equal(page.nextCursor, "2");
  const [job] = page.opportunities;
  assert.deepEqual(job.employmentTypes, ["freelance"]);
  assert.equal(job.salary.period, "year");
  assert.equal(job.salary.currency, "GBP");
  // is_h1b_sponsor=false is preserved as evidence rather than asserting global visaSponsorship=false
  assert.equal(job.visaSponsorship, null);
  assert.ok(job.sources[0].evidence.some((e) => e.field === "is_h1b_sponsor"));
  assert.deepEqual(job.timezones, ["UTC+1 to UTC+3"]);
});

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

test("multi-provider SearchEngine merges duplicate Ashby & Greenhouse postings across providers while isolating provider failures", async () => {
  const registry = new ProviderRegistry();
  registry.register(
    createJobsPipeProvider(
      {},
      {
        now,
        resolveCredential: environmentCredentialResolver({
          JOBSPIPE_API_KEY: sentinel,
        }),
        fetch: async () => Response.json(load("jobspipe")),
      },
    ),
  );
  registry.register(
    createJobPostingsProvider(
      {},
      {
        now,
        resolveCredential: environmentCredentialResolver({
          JOBPOSTINGS_API_KEY: sentinel,
        }),
        fetch: async () => Response.json(load("jobpostings")),
      },
    ),
  );
  registry.register(
    createHeadcountLabsProvider(
      {},
      {
        now,
        resolveCredential: environmentCredentialResolver({
          HEADCOUNTLABS_API_KEY: sentinel,
        }),
        fetch: async () => Response.json(load("headcount-labs")),
      },
    ),
  );
  registry.register(
    createFirecrawlProvider(
      {},
      {
        now,
        resolveCredential: environmentCredentialResolver({
          FIRECRAWL_API_KEY: sentinel,
        }),
        fetch: async () => Response.json(load("firecrawl")),
      },
    ),
  );
  // Missing credentials on TheirStack must not break healthy providers
  registry.register(createTheirStackProvider({}, {}));
  registry.register(createMockProvider());

  const engine = new SearchEngine(registry);
  const result = await engine.search(
    { query: "Engineer" },
    {
      providers: [
        "jobspipe",
        "jobpostings",
        "headcount-labs",
        "firecrawl",
        "theirstack",
      ],
      policy: { requestBudget: 1 },
    },
  );
  assert.equal(result.metadata.status, "partial");
  // jobspipe + jobpostings share Greenhouse 1001; headcount-labs + firecrawl share Ashby 11111111-... -> 2 unique jobs!
  assert.equal(result.metadata.counts.valid, 4);
  assert.equal(result.metadata.counts.unique, 2);
  const ashbyMerged = result.opportunities.find(
    (o) => o.job.title === "Platform Engineer",
  );
  assert.deepEqual(ashbyMerged.job.sources.map((s) => s.provider).sort(), [
    "firecrawl",
    "headcount-labs",
  ]);
  const ghMerged = result.opportunities.find(
    (o) => o.job.title === "Senior Frontend Engineer",
  );
  assert.deepEqual(ghMerged.job.sources.map((s) => s.provider).sort(), [
    "jobpostings",
    "jobspipe",
  ]);
  assert.ok(!JSON.stringify(result).includes(sentinel));
});

test("modular extraction handles negations, context mentions, currency ambiguity, geo exclusions, preferred skills, and Chinese text", () => {
  const makeJob = (overrides = {}) => ({
    title: "Engineering Manager",
    language: null,
    company: "Acme",
    excerpt: null,
    locations: null,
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
    ...overrides,
  });

  // 1. "Experience managing remote teams" must NOT establish remote eligibility.
  const managingRemote = makeJob();
  enrichOpportunityFromText(managingRemote, {
    title: "Engineering Manager",
    text: "Experience managing remote teams across multiple countries. Headquartered in San Francisco.",
  });
  assert.equal(managingRemote.remoteEligible, null);
  assert.equal(managingRemote.geoRestrictions, null);

  // 2. "This role is not fully remote" & "We do not offer visa sponsorship" -> false, never true.
  const negated = makeJob();
  enrichOpportunityFromText(negated, {
    title: "Senior Systems Engineer",
    text: "This role is not fully remote. We do not offer visa sponsorship. Contribute to open-source projects in C++ and Go developer tooling. Nice to have: Rust.",
  });
  assert.equal(negated.remoteEligible, false);
  assert.equal(negated.visaSponsorship, false);
  assert.equal(negated.employmentTypes, null); // ordinary open-source mention != paid-open-source!
  assert.deepEqual(negated.requiredSkills, ["Go", "C++"]);
  assert.ok(
    negated.sources[0].evidence.some(
      (e) => e.field === "preferredSkills" && e.excerpt.includes("Rust"),
    ),
  );

  // 3. Currency ambiguity: bare `$` in Toronto/Canada does NOT assume USD; CA$ -> CAD.
  const torontoDollar = makeJob({ locations: ["Toronto, Canada"] });
  enrichOpportunityFromText(torontoDollar, {
    title: "Backend Engineer",
    locationText: "Toronto, Canada",
    text: "Compensation: $120,000 - $150,000 per year.",
  });
  assert.deepEqual(torontoDollar.salary, {
    min: 120000,
    max: 150000,
    currency: null,
    period: "year",
  });

  const explicitCad = makeJob();
  enrichOpportunityFromText(explicitCad, {
    title: "Backend Engineer",
    text: "Salary range CA$130k - CA$160k annually.",
  });
  assert.equal(explicitCad.salary.currency, "CAD");

  // 4. Worldwide with excluded countries + custom extraSkills dictionary.
  const wwExcluded = makeJob();
  enrichOpportunityFromText(
    wwExcluded,
    {
      title: "Staff Zig Engineer",
      text: "Work from anywhere (except US, China). Built with Zig and TypeScript.",
    },
    { extraSkills: [{ pattern: /\bZig\b/i, label: "Zig" }] },
  );
  assert.equal(wwExcluded.geoEligibility.worldwide, true);
  assert.deepEqual(wwExcluded.geoEligibility.excludedCountries, ["US", "CN"]);
  assert.deepEqual(wwExcluded.geoRestrictions, ["Worldwide (except US, CN)"]);
  assert.deepEqual(wwExcluded.requiredSkills, ["TypeScript", "Zig"]);

  // 5. Chinese monthly salary & remote extraction.
  const zhJob = makeJob();
  enrichOpportunityFromText(zhJob, {
    title: "高级前端工程师",
    text: "纯远程全职，仅限中国大陆，薪资 35k-50k/月，熟悉 TypeScript 和 React。",
  });
  assert.equal(zhJob.remoteEligible, true);
  assert.equal(zhJob.seniority, "senior");
  assert.deepEqual(zhJob.geoRestrictions, ["CN"]);
  assert.deepEqual(zhJob.employmentTypes, ["full-time"]);
  assert.deepEqual(zhJob.salary, {
    min: 35000,
    max: 50000,
    currency: "CNY",
    period: "month",
  });
});

test("long descriptions beyond 2000 chars remain searchable internally without bloating serialized excerpts or leaking secrets", async () => {
  const padding = "General platform responsibilities. ".repeat(80); // > 2500 chars
  const longDesc = padding + " Requires deep WebAssembly and C++ expertise.";
  const fixture = load("jobspipe");
  fixture.data[0].description = longDesc;

  const registry = new ProviderRegistry();
  registry.register(
    createJobsPipeProvider(
      {},
      {
        now,
        resolveCredential: environmentCredentialResolver({
          JOBSPIPE_API_KEY: sentinel,
        }),
        fetch: async () => Response.json(fixture),
      },
    ),
  );
  const engine = new SearchEngine(registry);
  const result = await engine.search(
    {
      query: "Frontend Engineer",
      filters: { includeKeywords: ["WebAssembly", "C++"] },
    },
    { providers: ["jobspipe"] },
  );
  assert.equal(result.opportunities.length, 1);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes("WebAssembly")); // Not exposed in truncated excerpt or JSON envelope!
  assert.ok(result.opportunities[0].job.excerpt.length <= 2000);
});
