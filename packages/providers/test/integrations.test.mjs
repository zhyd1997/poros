import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  classifyCandidate,
  createExaProvider,
  createFirecrawlProvider,
  createGreenhouseProvider,
  environmentCredentialResolver,
  publicUrl,
  SCOPE_DOMAINS,
} from "@workspace/providers";
import { ProviderRegistry, SearchEngine } from "@workspace/core";

const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const query = { text: "frontend engineer", filters: {} };
const ctx = { limit: 10, cursor: null, signal: new AbortController().signal };
const now = () => new Date("2026-05-01T00:00:00Z");
const sentinel = "test-only-credential";
const deps = {
  now,
  resolveCredential: environmentCredentialResolver({ EXA_API_KEY: sentinel }),
};
function search(adapter) {
  return adapter.searchPage(query, ctx);
}
test("Exa defaults to broader bounded discovery without ATS-only allowlist and preserves unknown fields", async () => {
  let calls = 0;
  const provider = createExaProvider(
    {},
    {
      ...deps,
      fetch: async (url, init) => {
        calls++;
        assert.equal(url, "https://api.exa.ai/search");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "manual");
        assert.equal(init.signal, ctx.signal);
        assert.equal(init.headers["x-api-key"], sentinel);
        assert.ok(!init.body.includes(sentinel));
        const body = JSON.parse(init.body);
        assert.equal(body.query, query.text);
        assert.equal(body.type, "auto");
        assert.equal(body.numResults, 100);
        assert.deepEqual(body.contents, { highlights: true });
        // Default includes career-sites, so it does not silently force an ATS-only includeDomains filter.
        assert.equal(body.includeDomains, undefined);
        return Response.json(load("exa"));
      },
    },
  );
  const page = await provider.searchPage(query, { ...ctx, limit: 101 });
  assert.equal(calls, 1);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.errors, []);
  // Fixture has 1 valid ATS job, 1 ATS landing page ("All jobs"), and 1 unrelated blog post -> only 1 kept.
  assert.equal(page.opportunities.length, 1);
  const [job] = page.opportunities;
  assert.equal(job.excerpt, "Build interfaces in TypeScript.");
  assert.equal(job.publishedAt, null);
  assert.equal(job.visaSponsorship, null);
  assert.equal(
    job.sources[0].url,
    "https://job-boards.greenhouse.io/example/jobs/42",
  );
  assert.equal(job.sources[0].retrievedAt, now().toISOString());
  assert.equal(page.usage.estimatedCost.amount, 0.005);
  assert.equal(page.usage.reportedCost, null);
  assert.equal(page.usage.requests, 1);
});
test("missing or inaccessible credentials fail before transport; config never accepts credential or endpoint overrides", async () => {
  for (const resolver of [
    undefined,
    async () => {
      throw Error(sentinel);
    },
  ]) {
    const result = await search(
      createExaProvider(
        {},
        { resolveCredential: resolver, fetch: () => assert.fail() },
      ),
    );
    assert.equal(result.usage.requests, 0);
    assert.equal(result.errors[0].code, "unauthorized");
    assert.ok(!JSON.stringify(result).includes(sentinel));
  }
  for (const config of [{ apiKey: sentinel }, { url: "https://example.org" }])
    assert.throws(() => createExaProvider(config), /Invalid Exa/);
  for (const boards of [[], ["../example"], ["https://example.org"]])
    assert.throws(
      () => createGreenhouseProvider({ boards }),
      /Invalid Greenhouse/,
    );
});
test("Greenhouse queries one configured board per call with no credentials", async () => {
  const calls = [];
  const provider = createGreenhouseProvider(
    { boards: ["alpha", "beta", "alpha"] },
    {
      now,
      fetch: async (url, init) => {
        calls.push(url);
        assert.equal(init.headers, undefined);
        assert.equal(init.credentials, "omit");
        return Response.json(load("greenhouse"));
      },
    },
  );
  const first = await search(provider);
  assert.equal(first.opportunities.length, 1);
  assert.equal(first.nextCursor, "beta");
  const [job] = first.opportunities;
  assert.equal(job.sources[0].postingId, "alpha:42");
  assert.equal(job.excerpt, "Build interfaces in TypeScript.");
  assert.equal(job.publishedAt, null);
  assert.equal(job.remoteEligible, null);
  assert.equal(job.company, null);
  assert.deepEqual(job.locations, ["London"]);
  assert.equal(job.sources[0].evidence[0].field, "updated_at");
  const next = await provider.searchPage(query, {
    ...ctx,
    cursor: first.nextCursor,
  });
  assert.equal(next.nextCursor, null);
  const invalid = await provider.searchPage(query, { ...ctx, cursor: "rogue" });
  assert.equal(invalid.usage.requests, 0);
  assert.deepEqual(
    calls,
    ["alpha", "beta"].map(
      (s) =>
        "https://boards-api.greenhouse.io/v1/boards/" +
        s +
        "/jobs?content=true",
    ),
  );
});
for (const [status, code, retryable] of [
  [302, "invalid-response", false],
  [401, "unauthorized", false],
  [403, "unauthorized", false],
  [429, "rate-limited", true],
  [503, "unavailable", true],
]) {
  test("HTTP " + status + " maps to safe diagnostics", async () => {
    const result = await search(
      createExaProvider(
        {},
        {
          ...deps,
          fetch: async () =>
            new Response(sentinel, {
              status,
              headers: {
                "retry-after": "2",
                location: "https://example.org/" + sentinel,
              },
            }),
        },
      ),
    );
    assert.equal(result.errors[0].code, code);
    assert.equal(result.errors[0].retryable, retryable);
    assert.equal(result.errors[0].retryAfterMs, 2000);
    assert.ok(!JSON.stringify(result).includes(sentinel));
    assert.equal(result.usage.requests, 1);
  });
}
test("malformed and oversized bodies return bounded diagnostics", async () => {
  for (const response of [
    new Response("{"),
    Response.json({ oops: sentinel }),
    new Response("x".repeat(4 * 1024 * 1024 + 1)),
  ]) {
    const page = await search(
      createExaProvider({}, { ...deps, fetch: async () => response }),
    );
    assert.equal(page.errors[0].code, "invalid-response");
    assert.ok(!JSON.stringify(page).includes(sentinel));
  }
});
test("bad rows, echoed credentials and lookalike hosts do not contaminate valid results", async () => {
  const fixture = load("exa");
  fixture.results.unshift(
    null,
    { ...fixture.results[0], highlights: [sentinel] },
    {
      ...fixture.results[0],
      url: "https://job-boards.greenhouse.io.example.org/example/jobs/7",
    },
  );
  const result = await search(
    createExaProvider(
      {},
      { ...deps, fetch: async () => Response.json(fixture) },
    ),
  );
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.errors[0].code, "invalid-response");
  assert.ok(!JSON.stringify(result).includes(sentinel));
});
test("transport errors and caller cancellation redact the exception", async () => {
  const fetch = async () => {
    throw Error(sentinel);
  };
  const provider = createExaProvider({}, { ...deps, fetch });
  const result = await search(provider);
  assert.equal(result.errors[0].code, "unavailable");
  assert.equal(result.errors[0].retryable, true);
  const aborted = await provider.searchPage(query, {
    ...ctx,
    signal: AbortSignal.abort(sentinel),
  });
  assert.equal(aborted.errors[0].code, "cancelled");
  assert.equal(aborted.usage.requests, 0);
  assert.ok(!JSON.stringify([result, aborted]).includes(sentinel));
});
test("engine continues independent boards after a missing board and merges both providers' evidence", async () => {
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      {},
      { ...deps, fetch: async () => Response.json(load("exa")) },
    ),
  );
  registry.register(
    createGreenhouseProvider(
      { boards: ["missing", "example"] },
      {
        now,
        fetch: async (url) =>
          url.includes("/missing/")
            ? new Response(sentinel, { status: 404 })
            : Response.json(load("greenhouse")),
      },
    ),
  );
  const result = await new SearchEngine(registry).search(
    { query: query.text },
    { providers: ["greenhouse", "exa"] },
  );
  assert.equal(result.metadata.status, "partial");
  assert.equal(result.metadata.usage.requests, 3);
  assert.equal(result.opportunities.length, 1);
  assert.deepEqual(
    result.opportunities[0].job.sources.map((s) => s.provider),
    ["exa", "greenhouse"],
  );
  assert.ok(!JSON.stringify(result).includes(sentinel));
});

test("in-flight cancellation reaches the HTTP request without exposing its reason", async () => {
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const provider = createGreenhouseProvider(
    { boards: ["example"] },
    {
      fetch: (_, init) =>
        new Promise((_, reject) => {
          started.resolve();
          init.signal.addEventListener(
            "abort",
            () => reject(init.signal.reason),
            { once: true },
          );
        }),
    },
  );
  const pending = provider.searchPage(query, {
    ...ctx,
    signal: controller.signal,
  });
  await started.promise;
  controller.abort(sentinel);
  const page = await pending;
  assert.equal(page.errors[0].code, "cancelled");
  assert.ok(!JSON.stringify(page).includes(sentinel));
});

test("a small provider page size still finds eligible postings later on the same board", async () => {
  const original = load("greenhouse").jobs[0];
  const jobs = [{ ...original, id: 50, location: { name: "Paris" } }, original];
  let calls = 0;
  const registry = new ProviderRegistry();
  registry.register(
    createGreenhouseProvider(
      { boards: ["example"] },
      {
        now,
        fetch: async () => {
          calls++;
          return Response.json({ jobs });
        },
      },
    ),
  );
  const result = await new SearchEngine(registry).search(
    { query: query.text, filters: { locations: ["Paris"] } },
    {
      providers: ["greenhouse"],
      policy: { maxResults: 1, providerPageSize: 1, requestBudget: 2 },
    },
  );
  assert.equal(calls, 2);
  assert.equal(result.metadata.status, "complete");
  assert.deepEqual(
    result.opportunities.map((r) => r.job.sources[0].postingId),
    ["example:50"],
  );
});

test("Exa discovery deduplicates supported ATS posting paths across query variants", async () => {
  const registry = new ProviderRegistry();
  const slug = "example/12345678-1234-1234-1234-123456789abc";
  let calls = 0;
  registry.register(
    createExaProvider(
      {},
      {
        ...deps,
        fetch: async () => {
          calls++;
          return Response.json({
            results: ["jobs.lever.co", "jobs.ashbyhq.com"].map((host) => ({
              title: "Frontend Engineer",
              url:
                "https://" +
                host +
                "/" +
                slug +
                (calls === 1 ? "" : "/") +
                "?utm_source=test",
            })),
          });
        },
      },
    ),
  );
  const engine = new SearchEngine(registry, undefined, [
    {
      id: "fixture",
      async expand() {
        return { queries: ["frontend"] };
      },
    },
  ]);
  const result = await engine.search(
    { query: query.text },
    { providers: ["exa"], llm: { provider: "fixture", model: "fixture" } },
  );
  assert.equal(calls, 2);
  assert.equal(result.metadata.counts.valid, 4);
  assert.equal(result.metadata.counts.unique, 2);
});

test("Exa scopes, domain precedence, search modes, content modes, and single-request guarantee work cleanly", async () => {
  // 1. Explicit ATS-only mode sends curated ATS includeDomains and respects excludeDomains.
  let seenBody;
  let calls = 0;
  const atsProvider = createExaProvider(
    {
      scopes: ["ats"],
      excludeDomains: ["jobs.lever.co"],
      searchType: "lite",
      contentMode: "text",
      maxContentCharacters: 1200,
      maxResultsPerQuery: 15,
      startPublishedDate: "2026-04-01T00:00:00Z",
      userLocation: "US",
    },
    {
      ...deps,
      fetch: async (_url, init) => {
        calls++;
        seenBody = JSON.parse(init.body);
        return Response.json({
          results: [
            {
              title: "Staff Rust Engineer",
              url: "https://acme.wd5.myworkdayjobs.com/en-US/Careers/job/Remote/Staff-Rust-Engineer_R123",
              text: "Fully remote Rust systems role.",
            },
            {
              title: "Excluded Lever Role",
              url: "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
              text: "Should be excluded locally too.",
            },
            {
              title: "Company Career Role Outside ATS",
              url: "https://careers.example.com/jobs/frontend-123",
              text: "Frontend Engineer role",
            },
          ],
        });
      },
    },
  );
  const atsPage = await atsProvider.searchPage(query, { ...ctx, limit: 50 });
  assert.equal(calls, 1);
  assert.equal(seenBody.type, "lite");
  assert.equal(seenBody.numResults, 15);
  assert.deepEqual(seenBody.contents, { text: { maxCharacters: 1200 } });
  assert.equal(seenBody.startPublishedDate, "2026-04-01T00:00:00Z");
  assert.equal(seenBody.userLocation, "US");
  assert.ok(seenBody.includeDomains.includes("boards.greenhouse.io"));
  assert.ok(seenBody.includeDomains.includes("myworkdayjobs.com"));
  assert.ok(!seenBody.includeDomains.includes("jobs.lever.co"));
  assert.deepEqual(seenBody.excludeDomains, ["jobs.lever.co"]);
  assert.equal(atsPage.opportunities.length, 1);
  assert.equal(atsPage.opportunities[0].title, "Staff Rust Engineer");

  // 2. Multiple scopes still issue exactly ONE upstream request (no request amplification).
  let multiCalls = 0;
  let multiBody;
  const multiScope = createExaProvider(
    {
      scopes: ["ats", "career-sites", "job-boards", "community", "open-source"],
      contentMode: "none",
    },
    {
      ...deps,
      fetch: async (_url, init) => {
        multiCalls++;
        multiBody = JSON.parse(init.body);
        return Response.json({
          results: [
            {
              title: "Senior Frontend Engineer",
              url: "https://careers.acme.com/jobs/senior-frontend-engineer?req=R-99&utm_source=exa",
              highlights: ["Build React apps remotely."],
            },
            {
              title: "[Hiring] Remote TypeScript Engineer at StartupX",
              url: "https://news.ycombinator.com/item?id=42000123",
              highlights: [
                "We're hiring a Senior TypeScript Engineer, fully remote.",
              ],
            },
            {
              title: "Bounty $1,500: Add WebAuthn support",
              url: "https://github.com/example/project/issues/88",
              highlights: [
                "/bounty $1500 via Algora for implementing WebAuthn.",
              ],
            },
            {
              title: "Fix TypeScript 7 build error on Linux",
              url: "https://github.com/example/project/issues/89",
              highlights: ["Ordinary unpaid bug report with no reward."],
            },
            {
              title: "远程全职招聘高级前端工程师",
              url: "https://www.v2ex.com/t/1098765",
              highlights: ["纯远程全职，薪资 35k-50k，TypeScript React"],
            },
            {
              title: "电鸭社区 - 远程自由职业外包 React 开发",
              url: "https://eleduck.com/posts/abc123",
              highlights: ["远程外包项目，招聘前端工程师"],
            },
            {
              title: "Careers at Acme",
              url: "https://acme.com/careers",
              highlights: ["Join our team!"],
            },
          ],
        });
      },
    },
  );
  const multiPage = await multiScope.searchPage(query, ctx);
  assert.equal(multiCalls, 1);
  assert.equal(multiBody.includeDomains, undefined);
  assert.equal(multiBody.contents, undefined);
  // 5 valid opportunities: career-site, HN recruitment, GitHub bounty, V2EX, Eleduck.
  // Ordinary GitHub issue #89 and Acme /careers landing page are excluded!
  assert.equal(multiPage.opportunities.length, 5);
  // Functional query parameters (?req=R-99 and ?id=42000123) are preserved while utm_source is stripped.
  assert.equal(
    multiPage.opportunities[0].sources[0].url,
    "https://careers.acme.com/jobs/senior-frontend-engineer?req=R-99",
  );
  assert.equal(
    multiPage.opportunities[1].sources[0].url,
    "https://news.ycombinator.com/item?id=42000123",
  );
  // Paid GitHub bounty infers paid-open-source employment type.
  const bounty = multiPage.opportunities.find((o) =>
    o.sources[0].url.includes("/issues/88"),
  );
  assert.deepEqual(bounty.employmentTypes, ["paid-open-source"]);
  assert.equal(bounty.fieldStates.employmentTypes, "inferred");
  // Chinese V2EX post extracts inferred remote + full-time.
  const v2ex = multiPage.opportunities.find((o) =>
    o.sources[0].url.includes("v2ex.com"),
  );
  assert.equal(v2ex.remoteEligible, true);
  assert.deepEqual(v2ex.employmentTypes, ["full-time"]);

  // 3. Invalid config combinations fail fast.
  assert.throws(() => createExaProvider({ scopes: ["custom"] }), /custom/);
  assert.throws(
    () => createExaProvider({ searchType: "lite", maxAgeHours: 24 }),
    /Invalid Exa/,
  );
  assert.throws(
    () => createExaProvider({ contentMode: "none", maxContentCharacters: 500 }),
    /Invalid Exa/,
  );
  assert.throws(
    () =>
      createExaProvider({
        startPublishedDate: "2026-06-01T00:00:00Z",
        endPublishedDate: "2026-05-01T00:00:00Z",
      }),
    /Invalid Exa/,
  );
});

test("deterministic candidate classifier distinguishes all 9 opportunity and non-opportunity categories", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  assert.equal(
    check(
      "https://boards.greenhouse.io/acme/jobs/123",
      "Senior Backend Engineer",
    ).kind,
    "job-posting",
  );
  assert.equal(
    check(
      "https://careers.acme.com/jobs/staff-frontend-engineer",
      "Staff Frontend Engineer",
    ).kind,
    "job-posting",
  );
  assert.equal(
    check(
      "https://news.ycombinator.com/item?id=999",
      "Acme (YC S24) is hiring a Senior Systems Engineer",
      "Remote full-time role",
    ).kind,
    "recruitment-post",
  );
  assert.equal(
    check(
      "https://reddit.com/r/forhire/comments/abc/hiring_react_dev/",
      "[Hiring] Freelance React Developer for 3-month contract",
      "$80/hour freelance gig",
    ).kind,
    "freelance-opportunity",
  );
  assert.equal(
    check(
      "https://reddit.com/r/forhire/comments/def/for_hire_react_dev/",
      "[For Hire] Senior React Developer available",
      "Looking for freelance work",
    ).kind,
    "unrelated",
  );
  assert.equal(
    check(
      "https://github.com/org/repo/issues/10",
      "Implement dark mode",
      "Users want a dark theme.",
    ).kind,
    "unrelated",
  );
  assert.equal(
    check(
      "https://github.com/org/repo/issues/11",
      "Bounty $800: Implement OAuth PKCE",
      "Reward $800 USD via Algora upon PR merge.",
    ).kind,
    "bounty",
  );
  assert.equal(
    check(
      "https://github.com/org/repo/discussions/22",
      "Paid Open Source Fellowship 2026",
      "Open source grant program with $6,000 stipend for contributors.",
    ).kind,
    "paid-open-source",
  );
  assert.equal(
    check("https://wellfound.com/jobs", "Remote Frontend Jobs").kind,
    "listing-page",
  );
  assert.equal(
    check("https://acme.com/careers", "Careers at Acme").kind,
    "career-landing-page",
  );
  assert.equal(
    check(
      "https://example.org/post/2026",
      "Senior Engineer",
      "Competitive salary $150,000",
    ).kind,
    "uncertain",
  );
  assert.equal(
    check(
      "https://job-boards.greenhouse.io.evil.example/acme/jobs/1",
      "Senior Frontend Engineer",
    ).kind,
    "unrelated",
  );

  // publicUrl preserves functional query params and strips only tracking params.
  assert.equal(
    publicUrl(
      "https://careers.acme.com/apply?req=42&lang=en&utm_source=exa&gclid=abc#top",
    )?.href,
    "https://careers.acme.com/apply?req=42&lang=en",
  );
});

test("candidate classifier rejects aggregate recruitment pages, bounty directories, and company-wide announcements", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  // HN monthly Who is hiring? thread
  const hnMonthly = check(
    "https://news.ycombinator.com/item?id=42000001",
    "Ask HN: Who is hiring? (April 2026)",
    "Please state the job location. Remote Senior Frontend Engineer, Backend Developer.",
  );
  assert.equal(hnMonthly.accepted, false);
  assert.equal(hnMonthly.kind, "listing-page");

  // Recruitment megathreads (EN & ZH)
  assert.equal(
    check(
      "https://reddit.com/r/cscareerquestions/comments/xyz/monthly_hiring_megathread/",
      "April 2026 Hiring Megathread",
      "Post open Senior Engineer roles here. We are hiring!",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://www.v2ex.com/t/1099001",
      "2026年5月远程招聘汇总贴",
      "本帖汇总各公司前端工程师、后端开发岗位招聘信息",
    ).accepted,
    false,
  );

  // Job board category / listing pages
  assert.equal(
    check(
      "https://remoteok.com/remote-jobs/remote-react-jobs",
      "Remote React Jobs",
      "Browse 120+ remote React developer jobs",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://careers.acme.com/jobs/engineering",
      "Engineering Jobs at Acme",
      "Explore all open engineering roles across our teams.",
    ).accepted,
    false,
  );

  // Company-wide hiring announcement without a specific role
  assert.equal(
    check(
      "https://blog.acme.com/posts/we-are-hiring-2026",
      "We're hiring across Engineering, Product, and Design!",
      "Acme raised Series B and is hiring across multiple teams and roles.",
    ).accepted,
    false,
  );

  // Bounty directories
  const algoraDir = check(
    "https://algora.io/acme/bounties",
    "Acme Open Bounties | Algora",
    "$25,000 in total active bounties across open issues.",
  );
  assert.equal(algoraDir.accepted, false);
  assert.equal(algoraDir.kind, "listing-page");
});

test("candidate classifier distinguishes paid OSS/bounties, uncertain compensation, unpaid issues, discussions, and closed tasks", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  // Explicitly paid bounty on bounty platform detail page
  const paidAlgora = check(
    "https://algora.io/challenges/acme/123",
    "Implement WebAuthn passkeys",
    "Bounty reward: $1,500 USD upon PR merge.",
  );
  assert.equal(paidAlgora.accepted, true);
  assert.equal(paidAlgora.kind, "bounty");

  // Bounty host or keyword alone without explicit monetary amount -> uncertain (NOT confirmed paid!)
  const noAmountAlgora = check(
    "https://algora.io/challenges/acme/124",
    "Add OAuth2 PKCE support",
    "Open bounty task on Algora, reward details TBD.",
  );
  assert.equal(noAmountAlgora.accepted, false);
  assert.equal(noAmountAlgora.kind, "uncertain");
  assert.equal(noAmountAlgora.confidence, "unknown");

  const ghTbdBounty = check(
    "https://github.com/org/repo/issues/55",
    "Bounty: Add streaming SSR support",
    "Bounty available for this feature, compensation TBD.",
  );
  assert.equal(ghTbdBounty.accepted, false);
  assert.equal(ghTbdBounty.kind, "uncertain");

  // Explicitly unpaid issue (even if it mentions another dollar amount)
  const unpaid = check(
    "https://github.com/org/repo/issues/56",
    "Add dark mode theme",
    "Note: this is an unpaid issue with no bounty (unlike our $500 security bounty).",
  );
  assert.equal(unpaid.accepted, false);
  assert.equal(unpaid.kind, "unrelated");

  // General bounty discussion
  const discussion = check(
    "https://github.com/org/repo/discussions/57",
    "RFC: Should we introduce a $1,000 bounty program?",
    "Let's discuss bounty policy and how bounties work for contributors.",
  );
  assert.equal(discussion.accepted, false);
  assert.equal(discussion.kind, "unrelated");

  // Closed/awarded/completed bounty
  const closedBounty = check(
    "https://github.com/org/repo/issues/58",
    "[Closed] Bounty $1,500: Implement WebAuthn",
    "Bounty awarded and completed via Algora.",
  );
  assert.equal(closedBounty.accepted, false);
});

test("candidate classifier distinguishes employer recruitment and client freelance projects from job-seekers and self-promotion (EN & ZH)", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  // Client-posted freelance projects (EN & ZH) -> accepted
  assert.equal(
    check(
      "https://reddit.com/r/forhire/comments/client1/hiring_nextjs_dev/",
      "[Hiring] Looking for a freelance Next.js developer",
      "Need a contractor to build an analytics dashboard, budget $5,000 fixed-price.",
    ).kind,
    "freelance-opportunity",
  );
  assert.equal(
    check(
      "https://eleduck.com/posts/client-zh-1",
      "寻找远程外包前端工程师开发 SaaS 管理后台",
      "公司招聘兼职外包 React / TypeScript 工程师，工期 2 个月，预算 30000 元。",
    ).kind,
    "freelance-opportunity",
  );

  // Developer self-promotion / service ads (EN & ZH) -> rejected
  assert.equal(
    check(
      "https://example.dev/services",
      "Senior React Developer — Freelance Services ($90/hr)",
      "I am a freelance React developer offering custom web development services. Hire me for your next project!",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://www.v2ex.com/t/1099111",
      "个人接单：提供 React / Node.js 远程外包开发服务",
      "8年全栈工程师，承接各类前端、小程序外包项目，价格 5000 元起，欢迎联系。",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://eleduck.com/posts/dev-self-promo",
      "独立开发者承接远程外包项目，熟悉 TypeScript / Next.js",
      "可接单，按小时计费 300 元/小时，有丰富 SaaS 开发经验。",
    ).accepted,
    false,
  );

  // Job-seeker posts (including when seeker intent appears in body text) & portfolios -> rejected
  assert.equal(
    check(
      "https://www.v2ex.com/t/1099222",
      "Senior Frontend Engineer (React / TypeScript)",
      "5年前端开发经验，目前正在求职远程全职岗位，期望薪资 35k-45k。",
    ).accepted,
    false,
  );
  assert.equal(
    check(
      "https://janedoe.dev/about",
      "Jane Doe — Senior Frontend Engineer Portfolio",
      "Open to work and looking for my next remote engineering role. Freelance availability.",
    ).accepted,
    false,
  );
});

test("candidate classifier rejects explicitly inactive opportunities including ATS URLs without false positives", () => {
  const check = (url, title, text = "") =>
    classifyCandidate({ url: new URL(url), title, text });

  // Closed ATS posting must NOT be accepted as active confirmed opportunity
  const closedAts = check(
    "https://boards.greenhouse.io/acme/jobs/12345",
    "Senior Frontend Engineer",
    "This job is no longer available. Applications are closed.",
  );
  assert.equal(closedAts.accepted, false);

  const filledAts = check(
    "https://jobs.lever.co/acme/12345678-1234-1234-1234-123456789abc",
    "Staff Backend Engineer",
    "Sorry, this position has been filled and is no longer accepting applications.",
  );
  assert.equal(filledAts.accepted, false);

  const closedZh = check(
    "https://www.v2ex.com/t/1099333",
    "[已关闭] 远程全职招聘高级前端工程师",
    "该职位已招满，已停止招聘，感谢关注。",
  );
  assert.equal(closedZh.accepted, false);

  // Normal wording mentioning future closing date or close collaboration must NOT false-positive
  const activeAts = check(
    "https://boards.greenhouse.io/acme/jobs/12346",
    "Senior Frontend Engineer",
    "Work closely with design. Applications close on July 31, 2026.",
  );
  assert.equal(activeAts.accepted, true);
  assert.equal(activeAts.kind, "job-posting");
});

test("candidate classification uncertainty is preserved through normalization, filtering, and ranking even with no filters", async () => {
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      {
        scopes: ["ats", "web"],
        includeUncertainCandidates: true,
      },
      {
        ...deps,
        fetch: async () =>
          Response.json({
            results: [
              {
                title: "Senior Frontend Engineer",
                url: "https://boards.greenhouse.io/acme/jobs/7001",
                highlights: ["Build React and TypeScript applications."],
              },
              {
                title: "Senior Frontend Engineer",
                url: "https://example.org/notes/frontend-2026",
                highlights: [
                  "Senior Frontend Engineer discussion with salary $150,000 mentioned.",
                ],
              },
            ],
          }),
      },
    ),
  );

  const engine = new SearchEngine(registry);
  // Even with NO eligibility filters requested, uncertain candidate must NOT be matchStatus="confirmed"!
  const unfiltered = await engine.search(
    { query: "Senior Frontend Engineer" },
    { providers: ["exa"] },
  );
  assert.equal(unfiltered.opportunities.length, 2);
  const confirmedAts = unfiltered.opportunities.find((o) =>
    o.job.sources[0].url.includes("greenhouse.io"),
  );
  const uncertainWeb = unfiltered.opportunities.find((o) =>
    o.job.sources[0].url.includes("example.org"),
  );
  assert.equal(confirmedAts.matchStatus, "confirmed");
  assert.equal(uncertainWeb.matchStatus, "uncertain");
  assert.ok(uncertainWeb.uncertainFields?.includes("candidateClassification"));
  assert.equal(
    uncertainWeb.job.fieldStates?.candidateClassification,
    "unknown",
  );
  assert.ok(
    uncertainWeb.job.sources[0].evidence.some(
      (e) => e.field === "candidate_kind" && e.excerpt === "uncertain",
    ),
  );
  // Confirmed ATS posting ranks above uncertain web candidate!
  assert.equal(
    unfiltered.opportunities[0].job.sources[0].url,
    confirmedAts.job.sources[0].url,
  );

  // Under confirmed-only, uncertain candidates are excluded.
  const confirmedOnly = await engine.search(
    {
      query: "Senior Frontend Engineer",
      filters: { unknownPolicy: "confirmed-only" },
    },
    { providers: ["exa"] },
  );
  assert.equal(confirmedOnly.opportunities.length, 1);
  assert.equal(confirmedOnly.opportunities[0].matchStatus, "confirmed");
});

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
