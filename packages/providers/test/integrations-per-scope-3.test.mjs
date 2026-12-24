import test from "node:test";
import assert from "node:assert/strict";
import { createExaProvider } from "@workspace/providers";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { deps } from "./integrations-helpers.mjs";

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
