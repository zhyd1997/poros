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
