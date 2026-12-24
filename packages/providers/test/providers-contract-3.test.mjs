import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createFirecrawlProvider,
  createHeadcountLabsProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createMockProvider,
  createTheirStackProvider,
  createTheJobsApiProvider,
  enrichOpportunityFromText,
  environmentCredentialResolver,
} from "@workspace/providers";
import { load, now, sentinel } from "./providers-contract-helpers.mjs";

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
  registry.register(
    createTheJobsApiProvider(
      { sandbox: true },
      { now, fetch: async () => Response.json(load("thejobsapi")) },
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
        "thejobsapi",
      ],
      policy: { requestBudget: 1 },
    },
  );
  assert.equal(result.metadata.status, "partial");
  // jobspipe + jobpostings + thejobsapi share Greenhouse 1001; headcount-labs + firecrawl share Ashby 11111111-... -> 2 unique jobs!
  assert.equal(result.metadata.counts.valid, 5);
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
    "thejobsapi",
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
