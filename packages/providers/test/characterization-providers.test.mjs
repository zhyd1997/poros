import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyCandidate,
  createExaProvider,
  createFirecrawlProvider,
  createGreenhouseProvider,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createPublicPagePublicationVerifier,
  createSerpApiProvider,
  createTheirStackProvider,
  environmentCredentialResolver,
  extractPublicationMetadataFromHtml,
  isSafePublicVerificationUrl,
  planWebDiscoveryExecution,
  resolvePerScopeDiscoveryPlans,
} from "../dist/index.js";

const NOW = new Date("2026-12-01T12:00:00Z");
const NOW_ISO = NOW.toISOString();

function classify(url, title, text = "") {
  return classifyCandidate({ url: new URL(url), title, text });
}

test("classifyCandidate preserves ordered deterministic rules across candidate kinds", () => {
  const cases = [
    [
      "https://job-boards.greenhouse.io.evil.example/acme/jobs/123",
      "Senior Engineer",
      "Apply now",
      { kind: "unrelated", accepted: false, originType: "web" },
    ],
    [
      "https://boards.greenhouse.io/acme/jobs/12345",
      "Senior Backend Engineer",
      "This position has been filled.",
      { kind: "unrelated", accepted: false, originType: "ats" },
    ],
    [
      "https://boards.greenhouse.io/acme/jobs/12345",
      "Senior Backend Engineer",
      "Build APIs",
      {
        kind: "job-posting",
        accepted: true,
        isAtsPosting: true,
        originType: "ats",
      },
    ],
    [
      "https://boards.greenhouse.io/acme",
      "Careers at Acme",
      "",
      {
        kind: "career-landing-page",
        accepted: false,
        isAtsPosting: false,
        originType: "ats",
      },
    ],
    [
      "https://algora.io/org/bounty-123",
      "Fix parser bug",
      "Reward $500 USDC",
      {
        kind: "bounty",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
        originType: "open-source",
      },
    ],
    [
      "https://algora.io/bounties",
      "Explore Bounties",
      "",
      { kind: "listing-page", accepted: false, originType: "open-source" },
    ],
    [
      "https://github.com/acme/repo/issues/42",
      "Unpaid issue: fix docs",
      "No bounty available",
      { kind: "unrelated", accepted: false, originType: "open-source" },
    ],
    [
      "https://github.com/acme/repo/issues/43",
      "Paid open source grant for contributor",
      "Stipend $1500 USD",
      {
        kind: "paid-open-source",
        accepted: true,
        inferredEmploymentType: "paid-open-source",
        originType: "open-source",
      },
    ],
    [
      "https://github.com/acme/repo/issues/44",
      "Should we add a bounty program?",
      "Bounty discussion ideas",
      { kind: "unrelated", accepted: false, originType: "open-source" },
    ],
    [
      "https://github.com/acme/repo/issues/45",
      "Ordinary bug report",
      "Crashes on empty input",
      { kind: "unrelated", accepted: false, originType: "open-source" },
    ],
    [
      "https://news.ycombinator.com/item?id=123456",
      "Ask HN: Who is hiring? (December 2026)",
      "Monthly thread",
      { kind: "listing-page", accepted: false, originType: "community" },
    ],
    [
      "https://news.ycombinator.com/item?id=123457",
      "[For Hire] Senior Engineer",
      "Open to work",
      { kind: "unrelated", accepted: false, originType: "community" },
    ],
    [
      "https://v2ex.com/t/999001",
      "诚聘远程全栈工程师",
      "薪资 30k-45k 岗位职责: TypeScript",
      { kind: "recruitment-post", accepted: true, originType: "community" },
    ],
    [
      "https://www.reddit.com/r/forhire/comments/abc/hiring_freelance_dev/",
      "[Hiring] Freelance React Engineer",
      "Contract work hourly rate",
      {
        kind: "freelance-opportunity",
        accepted: true,
        inferredEmploymentType: "freelance",
        originType: "community",
      },
    ],
    [
      "https://wellfound.com/jobs/98765",
      "Staff Engineer",
      "Remote",
      { kind: "job-posting", accepted: true, originType: "job-board" },
    ],
    [
      "https://remoteok.com/remote-jobs/engineering",
      "Remote Engineering Jobs",
      "",
      { kind: "listing-page", accepted: false, originType: "job-board" },
    ],
    [
      "https://example.com/blog/tips",
      "Job Search Tips for Engineers",
      "",
      { kind: "unrelated", accepted: false, originType: "web" },
    ],
    [
      "https://careers.acme.example/roles/staff-ts",
      "Staff TypeScript Engineer",
      "We are hiring",
      { kind: "job-posting", accepted: true, originType: "career-site" },
    ],
    [
      "https://acme.example/post/hiring",
      "We are hiring",
      "Join our mission today",
      { kind: "uncertain", accepted: false, originType: "web" },
    ],
    [
      "https://acme.example/jobs/old",
      "Frontend Engineer",
      "该职位已关闭，停止接收简历",
      { kind: "unrelated", accepted: false, originType: "web" },
    ],
  ];

  for (const [url, title, text, expected] of cases) {
    const result = classify(url, title, text);
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(
        result[key],
        value,
        `${url} (${title}): expected ${key}=${value}, got ${result[key]}`,
      );
    }
  }
});

test("resolvePerScopeDiscoveryPlans and planWebDiscoveryExecution deduplicate units and honor exclusions", () => {
  const { configuredScopes, scopePlans } = resolvePerScopeDiscoveryPlans({
    scopes: ["ats", "community", "career-sites"],
    excludeDomains: ["reddit.com", "boards.greenhouse.io"],
  });
  assert.deepEqual(configuredScopes, ["ats", "community", "career-sites"]);
  assert.ok(scopePlans.has("ats"));
  assert.ok(
    !scopePlans.get("ats").includeDomains.includes("boards.greenhouse.io"),
  );
  assert.ok(!scopePlans.get("community").includeDomains.includes("reddit.com"));
  assert.equal(scopePlans.get("career-sites").includeDomains, undefined);

  const plan = planWebDiscoveryExecution({
    strategy: "per-scope",
    combinedPlan: scopePlans.get("career-sites"),
    scopePlans,
    queries: [
      { text: "TypeScript engineer", origin: "user" },
      { text: "typescript   engineer", origin: "expanded" },
    ],
    maxUnits: 4,
  });
  assert.equal(plan.strategy, "per-scope");
  assert.equal(plan.units.length, 3);
  assert.deepEqual(
    plan.units.map((u) => u.id),
    ["ats:0", "community:0", "career-sites:0"],
  );
});

test("verification helpers enforce SSRF rules, precedence, and redirect cap", async () => {
  assert.ok(isSafePublicVerificationUrl("https://careers.example.com/jobs/1"));
  assert.equal(
    isSafePublicVerificationUrl("http://careers.example.com/jobs/1"),
    null,
  );
  assert.equal(isSafePublicVerificationUrl("https://127.0.0.1/jobs/1"), null);
  assert.equal(isSafePublicVerificationUrl("https://localhost/jobs/1"), null);
  assert.equal(
    isSafePublicVerificationUrl(
      "https://metadata.google.internal/computeMetadata",
    ),
    null,
  );

  const atsJson = extractPublicationMetadataFromHtml(
    JSON.stringify({ first_published: "2026-11-20T09:00:00Z" }),
    "application/json; charset=utf-8",
    NOW_ISO,
  );
  assert.equal(atsJson.status, "verified");
  assert.equal(atsJson.sourcePrecedence, "ats-metadata");

  const jsonLdHtml = `<html><head><script type="application/ld+json">${JSON.stringify(
    {
      "@type": "JobPosting",
      datePosted: "2026-11-25",
      validThrough: "2026-11-28",
    },
  )}</script></head><body><p>Role details</p></body></html>`;
  const jsonLd = extractPublicationMetadataFromHtml(
    jsonLdHtml,
    "text/html",
    NOW_ISO,
  );
  assert.equal(jsonLd.status, "verified");
  assert.equal(jsonLd.sourcePrecedence, "json-ld");
  assert.equal(jsonLd.listingAvailability, "expired");

  let calls = 0;
  const verifier = createPublicPagePublicationVerifier({
    fetch: async () => {
      calls++;
      return new Response(null, {
        status: 302,
        headers: { location: `https://example.com/hop/${calls}` },
      });
    },
  });
  const redirected = await verifier.verify({
    url: "https://example.com/start",
    referenceTime: NOW_ISO,
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(redirected.status, "failed");
  assert.equal(redirected.errorCode, "invalid-response");
  assert.equal(redirected.requests, 3);
});

test("all 9 provider adapters expose expected identities and fail gracefully when unconfigured", async () => {
  const deps = {
    fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    now: () => NOW,
    resolveCredential: environmentCredentialResolver({}),
  };
  const ctx = {
    now: NOW,
    signal: AbortSignal.timeout(5000),
    pageSize: 5,
    cursor: null,
  };
  const query = { text: "TypeScript engineer", origin: "user" };
  assert.throws(
    () => createGreenhouseProvider({ boards: [] }, deps),
    TypeError,
  );
  const adapters = [
    ["exa", createExaProvider({}, deps)],
    ["firecrawl", createFirecrawlProvider({}, deps)],
    ["greenhouse", createGreenhouseProvider({ boards: ["acme"] }, deps)],
    ["headcount-labs", createHeadcountLabsProvider({}, deps)],
    ["jobo", createJoboProvider({}, deps)],
    ["jobpostings", createJobPostingsProvider({}, deps)],
    ["jobspipe", createJobsPipeProvider({}, deps)],
    ["serpapi", createSerpApiProvider({}, deps)],
    ["theirstack", createTheirStackProvider({}, deps)],
  ];
  for (const [id, adapter] of adapters) {
    assert.equal(adapter.id, id);
    const result = await adapter.searchPage(query, ctx);
    assert.ok(Array.isArray(result.opportunities));
    assert.ok(Array.isArray(result.errors));
  }
});
