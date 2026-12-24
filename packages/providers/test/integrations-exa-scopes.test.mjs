import test from "node:test";
import assert from "node:assert/strict";
import { createExaProvider } from "@workspace/providers";
import { query, ctx, deps } from "./integrations-helpers.mjs";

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
