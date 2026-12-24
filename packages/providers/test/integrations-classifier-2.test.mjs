import test from "node:test";
import assert from "node:assert/strict";
import { classifyCandidate, createExaProvider } from "@workspace/providers";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { deps } from "./integrations-helpers.mjs";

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
