import assert from "node:assert/strict";
import test from "node:test";
import { SearchEngine, ProviderRegistry } from "@workspace/core";
import { createExaProvider } from "@workspace/providers";
const title = "Frontend Engineer";
const url = "https://boards.greenhouse.io/example/jobs/123";
const row = { url, title, publishedDate: "2025-01-01" };
const second = { url: url + "4", title };
const enrichment = { enabled: true };
function success(url, fields) {
  return {
    statuses: [{ id: url, status: "success" }],
    results: [{ url, summary: JSON.stringify(fields) }],
    costDollars: { total: 0.02 },
  };
}
async function run({
  rows = [row],
  options = { enrichment },
  contents = () => success(url, { company: "Example" }),
  filters = {},
  policy = {},
  signal,
} = {}) {
  const calls = [];
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(options, {
      resolveCredential: () => "placeholder-key",
      fetch: async (endpoint, init) => {
        const body = JSON.parse(init.body);
        calls.push({ endpoint, body });
        if (endpoint.endsWith("/search"))
          return Response.json({ results: rows, costDollars: { total: 0.01 } });
        const data = await contents(body, init.signal);
        return data instanceof Response ? data : Response.json(data);
      },
    }),
  );
  const result = await new SearchEngine(registry).search(
    { query: title, filters },
    { providers: ["exa"], policy, signal },
  );
  return { calls, ...result };
}
test("structured extraction precedes strict filtering and retains precision, provenance and uncertainty", async () => {
  const filters = {
    remote: true,
    geoRestrictions: ["CN"],
    publishedFrom: "2025-03-01T00:00:00Z",
  };
  const contents = () =>
    success(url, {
      remoteEligible: true,
      geoRestrictions: ["CN"],
      publishedAt: "2025-03-02",
      visaSponsorship: null,
      applicationUrl: "https://localhost/apply",
      salary: { min: 10, max: 15, currency: "USD", period: "hour" },
    });
  const r = await run({
    filters,
    contents,
    rows: [row, row, second, { ...row, url: url + "5", title: "Sales" }],
  });
  assert.equal(r.calls.length, 2);
  const { body, endpoint } = r.calls[1];
  assert.equal(endpoint, "https://api.exa.ai/contents");
  assert.deepEqual(body.urls.sort(), [url, second.url]);
  assert.ok(body.summary.schema.properties.remoteEligible.anyOf);
  assert.match(body.summary.query, /ignore/i);
  const [{ job, matchStatus }] = r.opportunities;
  assert.equal(matchStatus, "uncertain");
  assert.equal(job.publishedWindow.precision, "date-only");
  assert.equal(job.publishedAt, null);
  assert.equal(job.fieldStates.publishedAt, "inferred");
  assert.equal(job.fieldStates.salary, "inferred");
  assert.equal(job.applicationUrl, url);
  assert.equal(job.visaSponsorship, null);
  assert.ok(job.sources[0].evidence.some((e) => e.field === "indexed_at"));
  assert.equal(r.metadata.status, "partial");
  assert.equal(r.metadata.counts.valid, 4);
  assert.equal(r.metadata.usage.estimatedCost.amount, 0.03);
  assert.equal(
    (
      await run({
        filters: { ...filters, unknownPolicy: "confirmed-only" },
        contents,
      })
    ).opportunities.length,
    0,
  );
  for (const geoRestrictions of [["US"], ["APAC"], null]) {
    const restricted = await run({
      filters: { geoRestrictions: ["CN"] },
      contents: () =>
        success(url, {
          geoRestrictions,
          remoteEligible: true,
          timezones: ["UTC+8"],
        }),
    });
    assert.equal(restricted.opportunities.length, 0);
  }
});
test("optional extraction is bounded, URL-safe, and off by default", async () => {
  for (const params of [
    { options: {} },
    { policy: { requestBudget: 1 } },
    { policy: { totalRequestBudget: 1 } },
    { policy: { providerBudgets: { exa: 1 } } },
    { rows: [{ ...row, url: url + "?token=private" }] },
    { rows: [{ ...row, text: "This position has been filled." }] },
  ]) {
    assert.equal((await run(params)).calls.length, 1);
  }
  assert.throws(() =>
    createExaProvider({ enrichment: { enabled: true, maxCandidates: 500 } }),
  );
});
test("empty, malformed, unsuccessful and unavailable extractions keep original results", async () => {
  const good = success(url, { company: "Example" });
  for (const data of [
    {},
    new Response("", { status: 403 }),
    new Response("", { status: 429 }),
    new Response("", { status: 402 }),
    { ...good, statuses: [{ id: url, status: "error" }] },
    ...["", "{", "null", '{"company":1}'].map((summary) => ({
      ...good,
      results: [{ url, summary }],
    })),
  ]) {
    const r = await run({ contents: () => data });
    assert.equal(r.opportunities[0].job.company, null);
    assert.equal(r.metadata.status, "partial");
    assert.equal(r.metadata.usage.requests, 2);
  }
});
test("enrichment timeout and cancellation retain dispatched usage", async () => {
  for (const abort of [false, true]) {
    const ctrl = new AbortController();
    const r = await run({
      options: { enrichment: { enabled: true, timeoutMs: 100 } },
      signal: ctrl.signal,
      contents: () => {
        if (abort) ctrl.abort();
        return new Promise(() => {});
      },
    });
    assert.equal(r.errors[0].code, abort ? "cancelled" : "timeout");
    assert.equal(r.metadata.usage.requests, 2);
    assert.equal(r.opportunities.length, 1);
  }
});
test("career and ATS seeds stay out of results, bounded one hop shares deduplication and enrichment", async () => {
  const seed = {
    url: "https://boards.greenhouse.io/example",
    title: "Open positions",
  };
  const employer = { url: "https://example.com/careers", title: "Careers" };
  const discovery = { enabled: true, maxSeeds: 2, subpages: 5 };
  const rows = [seed, seed, employer, row];
  const contents = (body) =>
    body.summary
      ? {
          statuses: body.urls.map((id) => ({ id, status: "success" })),
          results: body.urls.map((url) => ({
            url,
            summary: '{"company":"Example"}',
          })),
        }
      : {
          statuses: body.urls.map((id) => ({ id, status: "success" })),
          results: [
            {
              url: seed.url,
              subpages: [
                row,
                second,
                second,
                {
                  ...row,
                  url: url + "2",
                  text: "This position has been filled.",
                },
                seed,
              ],
            },
            {
              url: employer.url,
              subpages: [
                employer,
                { url: "https://example.com/login", title },
                { url: "https://elsewhere.com/jobs/123", title },
                { url: "https://jobs.lever.co/acme/aaaa", title },
              ],
            },
          ],
        };
  const r = await run({
    rows,
    options: { discovery, enrichment, excludeDomains: ["jobs.lever.co"] },
    contents,
  });
  assert.equal(r.calls.length, 3);
  assert.equal(r.calls[0].body.contents.subpages, undefined);
  const batch = r.calls[1].body;
  assert.deepEqual(batch.urls, [seed.url, employer.url]);
  assert.equal(batch.subpages, 5);
  assert.ok(batch.subpageTarget.includes("jobs"));
  assert.deepEqual(r.calls[2].body.urls.sort(), [url, second.url]);
  assert.equal(r.opportunities.length, 2);
  assert.equal(r.metadata.usage.requests, 3);
  assert.ok(r.opportunities.every((o) => o.job.company === "Example"));
  assert.ok(
    r.opportunities.some((o) =>
      o.job.sources.some((s) =>
        s.evidence.some((e) => e.field === "discovery_parent"),
      ),
    ),
  );
  assert.equal((await run({ rows, options: {}, contents })).calls.length, 1);
  assert.equal(
    (
      await run({
        rows,
        options: { discovery, enrichment },
        policy: { totalRequestBudget: 2 },
        contents,
      })
    ).calls.length,
    2,
  );
});

test("enrichment only targets Exa sources and respects confirmed data and hard mismatches", async () => {
  const { createJobsPipeProvider } = await import("@workspace/providers");
  const requested = [];
  const registry = new ProviderRegistry();
  registry.register(
    createExaProvider(
      { enrichment },
      {
        resolveCredential: () => "placeholder-key",
        fetch: async (endpoint, init) => {
          if (endpoint.endsWith("/search"))
            return Response.json({ results: [row] });
          requested.push(...JSON.parse(init.body).urls);
          return Response.json(
            success(url, {
              remoteEligible: true,
              company: "Other",
              publishedAt: "2025-02-02",
              seniority: "senior",
            }),
          );
        },
      },
    ),
  );
  registry.register(
    createJobsPipeProvider(
      { sandbox: true },
      {
        fetch: async () =>
          Response.json({
            data: [
              {
                id: 1,
                job_title: title,
                company: "Original",
                remote: false,
                final_url: url,
                date_posted: "2025-03-05T09:00:00Z",
              },
              { id: 2, job_title: title, final_url: second.url },
            ],
          }),
      },
    ),
  );
  const engine = new SearchEngine(registry);
  const opts = { providers: ["exa", "jobspipe"] };
  const rejected = await engine.search(
    { query: title, filters: { remote: true } },
    opts,
  );
  assert.equal(rejected.opportunities.length, 0);
  assert.deepEqual(requested, []);
  const mixed = await engine.search({ query: title }, opts);
  assert.deepEqual(requested, [url]);
  const { job } = mixed.opportunities.find((o) => o.job.sources.length === 2);
  assert.equal(job.remoteEligible, false);
  assert.equal(job.company, "Original");
  assert.equal(job.publishedAt, "2025-03-05T09:00:00Z");
  assert.equal(job.fieldStates.seniority, "inferred");
});

test("a missing application link can be inferred while availability stays evidence only", async () => {
  const source = "https://example.com/team/announcements/123";
  const rows = [
    {
      url: source,
      title,
      text: "We are hiring a Frontend Engineer. Apply now.",
    },
  ];
  for (const applicationUrl of [
    url,
    "https://example.com/apply",
    "https://example.com/apply?token=secret",
    "https://external.example/apply",
    "https://localhost/apply",
  ]) {
    const result = await run({
      rows,
      options: { scopes: ["web"], enrichment },
      contents: () =>
        success(source, {
          listingAvailability: "closed",
          applicationUrl,
          publishedAt: "2099-01-01",
        }),
    });
    const job = result.opportunities[0].job;
    assert.equal(job.listingAvailability, undefined);
    assert.equal(job.fieldStates.listingAvailability, undefined);
    assert.ok(
      job.sources[0].evidence.some(
        (e) => e.field === "listingAvailability" && e.status === "inferred",
      ),
    );
    assert.equal(job.publishedAt, null);
    if (
      applicationUrl === url ||
      applicationUrl === "https://example.com/apply"
    ) {
      assert.equal(job.applicationUrl, applicationUrl);
      assert.equal(job.fieldStates.applicationUrl, "inferred");
    } else assert.equal(job.applicationUrl, null);
  }
});
