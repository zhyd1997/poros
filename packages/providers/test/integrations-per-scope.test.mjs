import test from "node:test";
import assert from "node:assert/strict";
import {
  createExaProvider,
  createFirecrawlProvider,
  environmentCredentialResolver,
  SCOPE_DOMAINS,
} from "@workspace/providers";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { now, sentinel, deps } from "./integrations-helpers.mjs";

test("Exa per-scope executes independent scope requests with distinct domains, query shaping, cost aggregation, and provenance", async () => {
  const requests = [];
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      {
        scopeStrategy: "per-scope",
        scopes: [
          "ats",
          "career-sites",
          "job-boards",
          "community",
          "open-source",
        ],
        excludeDomains: ["jobs.lever.co"],
      },
      {
        ...deps,
        fetch: async (_url, init) => {
          const body = JSON.parse(init.body);
          requests.push(body);
          if (body.includeDomains?.includes("boards.greenhouse.io")) {
            return Response.json({
              costDollars: { total: 0.005 },
              results: [
                {
                  title: "Senior Rust Engineer",
                  url: "https://boards.greenhouse.io/acme/jobs/501",
                  highlights: ["Build distributed Rust services."],
                },
                // Excluded domain returned by upstream must still be rejected locally!
                {
                  title: "Excluded Lever Role",
                  url: "https://jobs.lever.co/acme/11111111-1111-1111-1111-111111111111",
                  highlights: ["Should be excluded."],
                },
              ],
            });
          }
          if (
            !body.includeDomains &&
            body.query.includes("job opening careers")
          ) {
            return Response.json({
              costDollars: { total: 0.005 },
              results: [
                {
                  title: "Staff Rust Engineer",
                  url: "https://careers.independent.dev/jobs/staff-rust-engineer",
                  highlights: ["Independently hosted career site posting."],
                },
                // Overlapping ATS posting returned by career-sites must deduplicate with ATS!
                {
                  title: "Senior Rust Engineer",
                  url: "https://boards.greenhouse.io/acme/jobs/501?utm_source=web",
                  highlights: ["Build distributed Rust services."],
                },
              ],
            });
          }
          if (body.includeDomains?.includes("wellfound.com")) {
            return Response.json({
              costDollars: { total: 0.005 },
              results: [
                {
                  title: "Rust Systems Engineer",
                  url: "https://wellfound.com/jobs/9001",
                  highlights: ["Startup hiring Rust engineer."],
                },
              ],
            });
          }
          if (body.includeDomains?.includes("news.ycombinator.com")) {
            return Response.json({
              costDollars: { total: 0.005 },
              results: [
                {
                  title: "[Hiring] Founding Rust Engineer (Remote)",
                  url: "https://news.ycombinator.com/item?id=43001122",
                  highlights: [
                    "We're hiring a remote Rust engineer. Direct founder role.",
                  ],
                },
              ],
            });
          }
          if (body.includeDomains?.includes("github.com")) {
            return Response.json({
              costDollars: { total: 0.005 },
              results: [
                {
                  title: "Bounty $2,000: Implement QUIC transport",
                  url: "https://github.com/org/repo/issues/404",
                  highlights: ["/bounty $2000 via Algora for Rust QUIC work."],
                },
                // Ordinary unpaid GitHub issue must still be rejected!
                {
                  title: "Refactor Rust clippy warnings",
                  url: "https://github.com/org/repo/issues/405",
                  highlights: ["Unpaid maintenance cleanup task."],
                },
              ],
            });
          }
          return Response.json({ results: [] });
        },
      },
    ),
  );

  const engine = new SearchEngine(registry);
  const res = await engine.search(
    { query: "Rust Engineer" },
    { providers: ["exa"], policy: { requestBudget: 5 } },
  );
  assert.equal(res.metadata.status, "complete");
  assert.equal(requests.length, 5);
  // 1. ATS scope applies ATS allowlist minus excluded jobs.lever.co, no extra query clutter.
  assert.equal(requests[0].query, "Rust Engineer");
  assert.ok(requests[0].includeDomains.includes("boards.greenhouse.io"));
  assert.ok(!requests[0].includeDomains.includes("jobs.lever.co"));
  assert.deepEqual(requests[0].excludeDomains, ["jobs.lever.co"]);
  // 2. career-sites NEVER inherits ATS allowlist and applies concise career-site shaping.
  assert.equal(requests[1].includeDomains, undefined);
  assert.equal(requests[1].query, "Rust Engineer job opening careers");
  assert.deepEqual(requests[1].excludeDomains, ["jobs.lever.co"]);
  // 3. job-boards applies curated job-board domains.
  assert.deepEqual(requests[2].includeDomains, [
    ...SCOPE_DOMAINS["job-boards"],
  ]);
  // 4. community applies curated community domains + concise hiring hint.
  assert.deepEqual(requests[3].includeDomains, [...SCOPE_DOMAINS.community]);
  assert.equal(requests[3].query, "Rust Engineer hiring");
  // 5. open-source applies curated OSS domains + paid/bounty hint.
  assert.deepEqual(requests[4].includeDomains, [
    ...SCOPE_DOMAINS["open-source"],
  ]);
  assert.equal(
    requests[4].query,
    "Rust Engineer paid open source bounty grant",
  );

  // 5 unique valid opportunities across all 5 scopes (duplicate ATS merged, unpaid issue & excluded Lever dropped).
  assert.equal(res.opportunities.length, 5);
  assert.equal(res.metadata.usage.requests, 5);
  assert.ok(Math.abs(res.metadata.usage.estimatedCost.amount - 0.025) < 1e-9);
  const p = res.metadata.providers[0];
  assert.equal(p.strategy, "per-scope");
  assert.equal(p.plannedUnits, 5);
  assert.equal(p.executedUnits, 5);
  assert.equal(p.skippedUnits, 0);
  assert.deepEqual(
    p.scopes.map((s) => [s.scope, s.status, s.attempts]),
    [
      ["ats", "complete", 1],
      ["career-sites", "complete", 1],
      ["job-boards", "complete", 1],
      ["community", "complete", 1],
      ["open-source", "complete", 1],
    ],
  );
  // Scope provenance preserves distinction between discovery_scope, candidate_kind, and origin_type.
  const careerOpp = res.opportunities.find((o) =>
    o.job.sources.some((s) => s.url.includes("careers.independent.dev")),
  );
  assert.ok(
    careerOpp.job.sources[0].evidence.some(
      (e) => e.field === "discovery_scope" && e.excerpt === "career-sites",
    ),
  );
  assert.ok(
    careerOpp.job.sources[0].evidence.some(
      (e) => e.field === "origin_type" && e.excerpt === "career-site",
    ),
  );
});

test("Firecrawl per-scope constructs bounded site:/-site: queries per scope, respects 500-char cap, and preserves exclusions", async () => {
  const bodies = [];
  const firecrawlDeps = {
    now,
    resolveCredential: environmentCredentialResolver({
      FIRECRAWL_API_KEY: sentinel,
    }),
    fetch: async (url, init) => {
      assert.equal(url, "https://api.firecrawl.dev/v2/search");
      const body = JSON.parse(init.body);
      bodies.push(body);
      if (body.query.includes("site:boards.greenhouse.io")) {
        return Response.json({
          success: true,
          data: {
            web: [
              {
                url: "https://boards.greenhouse.io/acme/jobs/701",
                title: "Senior TypeScript Engineer",
                description: "Full-time TypeScript role.",
              },
            ],
          },
        });
      }
      if (body.query.includes("site:news.ycombinator.com")) {
        return Response.json({
          success: true,
          data: {
            web: [
              {
                url: "https://news.ycombinator.com/item?id=990011",
                title: "[Hiring] Remote TypeScript Engineer at BetaCorp",
                description: "We're hiring a remote TypeScript engineer.",
              },
            ],
          },
        });
      }
      if (body.query.includes("site:github.com")) {
        return Response.json({
          success: true,
          data: {
            web: [
              {
                url: "https://github.com/org/ts-tool/issues/12",
                title: "Bounty $750: Add TypeScript 7 AST support",
                description: "Reward $750 USD via Algora for this bounty.",
              },
            ],
          },
        });
      }
      return Response.json({ success: true, data: { web: [] } });
    },
  };

  const registry = new ProviderRegistry();
  registry.register(
    createFirecrawlProvider(
      {
        scopeStrategy: "per-scope",
        scopes: ["ats", "career-sites", "community", "open-source"],
        excludeDomains: ["jobs.lever.co", "spam.example.org"],
        tbs: "qdr:w",
      },
      firecrawlDeps,
    ),
  );
  const res = await new SearchEngine(registry).search(
    { query: "TypeScript Engineer" },
    { providers: ["firecrawl"], policy: { requestBudget: 4 } },
  );
  assert.equal(res.metadata.status, "complete");
  assert.equal(bodies.length, 4);
  for (const body of bodies) {
    assert.ok(body.query.length <= 500);
    assert.ok(body.query.includes("-site:jobs.lever.co"));
    assert.ok(body.query.includes("-site:spam.example.org"));
    assert.equal(body.tbs, "qdr:w");
  }
  assert.ok(bodies[0].query.includes("site:boards.greenhouse.io"));
  assert.ok(!bodies[1].query.includes("site:boards.greenhouse.io"));
  assert.ok(bodies[1].query.includes("job opening careers"));
  assert.ok(bodies[2].query.includes("site:news.ycombinator.com"));
  assert.ok(bodies[2].query.includes("hiring"));
  assert.ok(bodies[3].query.includes("site:github.com"));
  assert.ok(bodies[3].query.includes("bounty"));
  assert.equal(res.opportunities.length, 3);
  assert.equal(res.metadata.providers[0].strategy, "per-scope");
});

test("Exa and Firecrawl deduplicate equivalent execution units, enforce custom domain precedence, and fail fast without credentials", async () => {
  // 1. Custom + web with explicit includeDomains collapse to 1 deduplicated unit (never bypassing includeDomains).
  const exaDup = createExaProvider({
    scopeStrategy: "per-scope",
    scopes: ["web", "custom"],
    includeDomains: ["careers.acme.com"],
  });
  const exaPlan = exaDup.planExecution({
    queries: [{ text: "Frontend Engineer", filters: {} }],
    maxUnits: 50,
  });
  assert.equal(exaPlan.strategy, "per-scope");
  assert.deepEqual(exaPlan.groups, ["web", "custom"]);
  assert.equal(exaPlan.units.length, 1);

  const fcDup = createFirecrawlProvider({
    scopeStrategy: "per-scope",
    scopes: ["ats", "job-boards"],
    includeDomains: ["careers.acme.com"],
  });
  const fcPlan = fcDup.planExecution({
    queries: [{ text: "Frontend Engineer", filters: {} }],
    maxUnits: 50,
  });
  assert.equal(fcPlan.units.length, 1);

  // 2. Excluding all curated domains of the sole selected scope throws in per-scope mode.
  assert.throws(
    () =>
      createExaProvider({
        scopeStrategy: "per-scope",
        scopes: ["community"],
        excludeDomains: [...SCOPE_DOMAINS.community],
      }),
    /excluded/,
  );

  // 3. Invalid scopeStrategy rejects fast.
  assert.throws(
    () => createExaProvider({ scopeStrategy: "adaptive" }),
    /Invalid Exa/,
  );
  assert.throws(
    () => createFirecrawlProvider({ scopeStrategy: "adaptive" }),
    /Invalid Firecrawl/,
  );

  // 4. Missing credentials short-circuit before HTTP and skip remaining scopes (0 HTTP calls).
  let httpCalls = 0;
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      {
        scopeStrategy: "per-scope",
        scopes: ["ats", "career-sites", "community", "open-source"],
      },
      {
        now,
        resolveCredential: () => undefined,
        fetch: async () => {
          httpCalls++;
          throw new Error("should not call fetch");
        },
      },
    ),
  );
  const unauthRes = await new SearchEngine(registry).search(
    { query: "Frontend Engineer" },
    { providers: ["exa"], policy: { requestBudget: 4 } },
  );
  assert.equal(httpCalls, 0);
  assert.equal(unauthRes.metadata.status, "failed");
  assert.equal(unauthRes.metadata.usage.requests, 0);
  assert.equal(unauthRes.metadata.providers[0].stopReason, "unauthorized");
  assert.deepEqual(
    unauthRes.metadata.providers[0].scopes.map((s) => [
      s.scope,
      s.status,
      s.stopReason,
    ]),
    [
      ["ats", "failed", "unauthorized"],
      ["career-sites", "skipped", "unauthorized"],
      ["community", "skipped", "unauthorized"],
      ["open-source", "skipped", "unauthorized"],
    ],
  );
});

test("mocked before-and-after comparison: combined single request vs per-scope coverage under bounded budgets", async () => {
  const scopes = [
    "ats",
    "career-sites",
    "job-boards",
    "community",
    "open-source",
  ];
  // Simulate an upstream web index where an unconstrained combined search is dominated by ATS listings,
  // while scope-targeted queries surface independent career sites, job boards, community posts, and paid OSS bounties.
  const mockTransport = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.includeDomains && !body.query.includes("job opening careers")) {
      // Combined open-web request dominated by ATS platforms.
      return Response.json({
        costDollars: { total: 0.005 },
        results: [
          {
            title: "Senior Frontend Engineer",
            url: "https://boards.greenhouse.io/alpha/jobs/101",
            highlights: ["TypeScript React full-time role."],
          },
          {
            title: "Frontend Engineer",
            url: "https://boards.greenhouse.io/beta/jobs/102",
            highlights: ["TypeScript React full-time role."],
          },
          {
            title: "Staff Frontend Engineer",
            url: "https://jobs.ashbyhq.com/gamma/11111111-1111-1111-1111-111111111111",
            highlights: ["TypeScript React role."],
          },
        ],
      });
    }
    if (body.includeDomains?.includes("boards.greenhouse.io")) {
      return Response.json({
        costDollars: { total: 0.005 },
        results: [
          {
            title: "Senior Frontend Engineer",
            url: "https://boards.greenhouse.io/alpha/jobs/101",
            highlights: ["TypeScript React full-time role."],
          },
        ],
      });
    }
    if (!body.includeDomains && body.query.includes("job opening careers")) {
      return Response.json({
        costDollars: { total: 0.005 },
        results: [
          {
            title: "Frontend Engineer",
            url: "https://careers.indiecloud.io/jobs/frontend-engineer",
            highlights: ["Independent employer career site."],
          },
        ],
      });
    }
    if (body.includeDomains?.includes("wellfound.com")) {
      return Response.json({
        costDollars: { total: 0.005 },
        results: [
          {
            title: "Founding Frontend Engineer",
            url: "https://wellfound.com/jobs/8801",
            highlights: ["Seed startup hiring frontend engineer."],
          },
        ],
      });
    }
    if (body.includeDomains?.includes("news.ycombinator.com")) {
      return Response.json({
        costDollars: { total: 0.005 },
        results: [
          {
            title: "[Hiring] Remote Frontend Contractor (React)",
            url: "https://news.ycombinator.com/item?id=44001122",
            highlights: [
              "We're hiring a freelance React frontend engineer, $95/hour.",
            ],
          },
        ],
      });
    }
    if (body.includeDomains?.includes("github.com")) {
      return Response.json({
        costDollars: { total: 0.005 },
        results: [
          {
            title: "Bounty $1,200: Build React accessibility inspector",
            url: "https://github.com/org/ui-kit/issues/77",
            highlights: ["/bounty $1200 via Algora for frontend contributor."],
          },
        ],
      });
    }
    return Response.json({ results: [] });
  };

  // Before (default combined strategy): 1 request, ATS-only candidates returned.
  const combinedReg = new ProviderRegistry();
  combinedReg.register(
    createExaProvider({ scopes }, { ...deps, fetch: mockTransport }),
  );
  const combinedRes = await new SearchEngine(combinedReg).search(
    { query: "Frontend Engineer" },
    { providers: ["exa"], policy: { requestBudget: 3 } },
  );
  assert.equal(combinedRes.metadata.usage.requests, 1);
  assert.equal(combinedRes.metadata.providers[0].strategy, "combined");
  assert.equal(combinedRes.metadata.providers[0].scopes, undefined);
  assert.equal(combinedRes.opportunities.length, 3);
  assert.ok(
    combinedRes.opportunities.every(
      (o) =>
        o.job.sources[0].url.includes("greenhouse.io") ||
        o.job.sources[0].url.includes("ashbyhq.com"),
    ),
  );

  // After (per-scope with default budget=3): strictly bounded to 3 requests, 2 skipped scopes reported.
  const budgetReg = new ProviderRegistry();
  budgetReg.register(
    createExaProvider(
      { scopeStrategy: "per-scope", scopes },
      { ...deps, fetch: mockTransport },
    ),
  );
  const budgetLimitedRes = await new SearchEngine(budgetReg).search(
    { query: "Frontend Engineer" },
    { providers: ["exa"], policy: { requestBudget: 3 } },
  );
  assert.equal(budgetLimitedRes.metadata.status, "partial");
  assert.equal(budgetLimitedRes.metadata.usage.requests, 3);
  assert.equal(budgetLimitedRes.opportunities.length, 3);
  assert.equal(budgetLimitedRes.metadata.providers[0].skippedUnits, 2);

  // After (per-scope with explicit budget=5): all 5 scopes execute and contribute distinct opportunity types.
  const fullReg = new ProviderRegistry();
  fullReg.register(
    createExaProvider(
      { scopeStrategy: "per-scope", scopes },
      { ...deps, fetch: mockTransport },
    ),
  );
  const fullPerScopeRes = await new SearchEngine(fullReg).search(
    { query: "Frontend Engineer" },
    { providers: ["exa"], policy: { requestBudget: 5 } },
  );
  assert.equal(fullPerScopeRes.metadata.status, "complete");
  assert.equal(fullPerScopeRes.metadata.usage.requests, 5);
  assert.equal(fullPerScopeRes.opportunities.length, 5);
  assert.ok(
    fullPerScopeRes.opportunities.some((o) =>
      o.job.sources[0].url.includes("news.ycombinator.com"),
    ),
  );
  assert.ok(
    fullPerScopeRes.opportunities.some((o) =>
      o.job.sources[0].url.includes("github.com/org/ui-kit/issues/77"),
    ),
  );

  // Provenance distinction: a candidate discovered through a community scope may still resolve to an ATS posting.
  const provReg = new ProviderRegistry();
  provReg.register(
    createExaProvider(
      {
        scopeStrategy: "per-scope",
        scopes: ["community"],
        includeDomains: ["boards.greenhouse.io", "news.ycombinator.com"],
      },
      {
        ...deps,
        fetch: async () =>
          Response.json({
            results: [
              {
                title: "Principal Backend Engineer",
                url: "https://boards.greenhouse.io/acme/jobs/9090",
                highlights: [
                  "Direct employer ATS posting linked from community.",
                ],
              },
            ],
          }),
      },
    ),
  );
  const provRes = await new SearchEngine(provReg).search(
    { query: "Backend Engineer" },
    { providers: ["exa"], policy: { requestBudget: 2 } },
  );
  assert.equal(provRes.opportunities.length, 1);
  const ev = provRes.opportunities[0].job.sources[0].evidence;
  assert.ok(
    ev.some((e) => e.field === "discovery_scope" && e.excerpt === "community"),
  );
  assert.ok(
    ev.some((e) => e.field === "candidate_kind" && e.excerpt === "job-posting"),
  );
  assert.ok(ev.some((e) => e.field === "origin_type" && e.excerpt === "ats"));
  assert.equal(provRes.opportunities[0].job.sources[0].provider, "exa");
  assert.equal(
    provRes.opportunities[0].job.applicationUrl,
    "https://boards.greenhouse.io/acme/jobs/9090",
  );
});
