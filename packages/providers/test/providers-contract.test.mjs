import assert from "node:assert/strict";
import test from "node:test";
import {
  builtInProviders,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  environmentCredentialResolver,
} from "@workspace/providers";
import { load, now, sentinel, baseCtx } from "./providers-contract-helpers.mjs";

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
    "thejobsapi",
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
