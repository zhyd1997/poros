import assert from "node:assert/strict";
import test from "node:test";
import { createTheJobsApiProvider } from "@workspace/providers";
import { load, now, sentinel, baseCtx } from "./providers-contract-helpers.mjs";

const query = { text: "C++ Engineer", filters: { remote: true } };

test("thejobsapi sandbox never resolves a credential and forwards opaque cursors", async () => {
  const requests = [];
  let resolutions = 0;
  const adapter = createTheJobsApiProvider(
    { sandbox: true },
    {
      now,
      resolveCredential: () => {
        resolutions++;
        return sentinel;
      },
      fetch: async (url, init) => {
        requests.push({ url: new URL(url), init });
        return Response.json(load("thejobsapi"));
      },
    },
  );
  const page = await adapter.searchPage(query, { ...baseCtx, limit: 1 });
  assert.deepEqual(page.errors, []);
  assert.equal(page.upstreamTotal, 2);
  assert.equal(page.usage.requests, 1);
  const [job] = page.opportunities;
  assert.equal(job.company, "Synthetic Labs");
  assert.equal(
    job.applicationUrl,
    "https://boards.greenhouse.io/synthetic/jobs/1001?gh_jid=1001",
  );
  assert.deepEqual(job.locations, ["Remote · United States"]);
  assert.deepEqual(job.employmentTypes, ["full-time"]);
  assert.equal(job.salary.period, "year");
  assert.equal(job.remoteEligible, true);
  assert.equal(page.nextCursor, "2026-05-01.1");
  await adapter.searchPage(query, { ...baseCtx, cursor: page.nextCursor });
  assert.equal(resolutions, 0);
  const { url, init } = requests[0];
  assert.equal(
    url.origin + url.pathname,
    "https://api.thejobsapi.com/v1/demo/jobs",
  );
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    title: query.text,
    remote: "true",
    limit: "1",
  });
  assert.equal(init.method, "GET");
  assert.equal(init.redirect, "manual");
  assert.equal(new Headers(init.headers).has("authorization"), false);
  assert.equal(requests[1].url.searchParams.get("cursor"), page.nextCursor);
});

test("thejobsapi keeps a weekly ceiling without inventing a zero floor", async () => {
  const fixture = load("thejobsapi");
  fixture.jobs[0].salary = {
    min: 0,
    max: 1200,
    currency: "USD",
    period: "WEEK",
  };
  const adapter = createTheJobsApiProvider(
    { sandbox: true },
    { now, fetch: async () => Response.json(fixture) },
  );
  const page = await adapter.searchPage(query, baseCtx);
  assert.deepEqual(page.opportunities[0].salary, {
    min: null,
    max: 1200,
    currency: "USD",
    period: "week",
  });
});

test("thejobsapi account uses a trusted key and preserves sparse pages", async () => {
  let seen;
  const adapter = createTheJobsApiProvider(
    { country: "CA" },
    {
      now,
      resolveCredential: (name) =>
        name === "THEJOBSAPI_KEY" ? sentinel : undefined,
      fetch: async (url, init) => {
        seen = { url: new URL(url), init };
        return Response.json({ jobs: [], next_cursor: "continue" });
      },
    },
  );
  const page = await adapter.searchPage(
    { text: "Engineer", filters: { remote: false } },
    baseCtx,
  );
  assert.equal(page.nextCursor, "continue");
  assert.equal(
    seen.url.origin + seen.url.pathname,
    "https://api.thejobsapi.com/v1/jobs",
  );
  assert.equal(seen.url.searchParams.get("country"), "CA");
  assert.equal(seen.url.searchParams.get("remote"), "false");
  assert.equal(seen.init.headers.Authorization, "Bearer " + sentinel);
  assert.ok(!seen.url.href.includes(sentinel));
  assert.ok(!JSON.stringify(page).includes(sentinel));
});

test("thejobsapi validates options and short-circuits before transport", async () => {
  for (const options of [
    { sandbox: true, country: "DE" },
    { apiKey: sentinel },
    { endpoint: "https://example.invalid" },
  ]) {
    assert.throws(() => createTheJobsApiProvider(options), TypeError);
  }
  const provider = createTheJobsApiProvider();
  for (const [ctx, code] of [
    [baseCtx, "unauthorized"],
    [{ ...baseCtx, signal: AbortSignal.abort() }, "cancelled"],
    [{ ...baseCtx, cursor: " " }, "invalid-request"],
  ]) {
    const page = await provider.searchPage(query, ctx);
    assert.equal(page.errors[0].code, code);
    assert.equal(page.usage.requests, 0);
  }
});

test("thejobsapi keeps valid rows and rejects malformed or secret-bearing data", async () => {
  const [job] = load("thejobsapi").jobs;
  for (const payload of [
    {},
    { jobs: [null, job, { ...job, title: sentinel }], next_cursor: sentinel },
  ]) {
    const adapter = createTheJobsApiProvider(
      {},
      {
        now,
        resolveCredential: () => sentinel,
        fetch: async () => Response.json(payload),
      },
    );
    const page = await adapter.searchPage(query, baseCtx);
    assert.equal(page.errors[0].code, "invalid-response");
    assert.equal(page.opportunities.length, payload.jobs ? 1 : 0);
    assert.ok(!JSON.stringify(page).includes(sentinel));
  }
});

test("thejobsapi maps transport failures without exposing response bodies", async () => {
  for (const [status, code] of [
    [302, "invalid-response"],
    [401, "unauthorized"],
    [402, "rate-limited"],
    [408, "timeout"],
    [429, "rate-limited"],
    [503, "unavailable"],
  ]) {
    const adapter = createTheJobsApiProvider(
      {},
      {
        now,
        resolveCredential: () => sentinel,
        fetch: async () =>
          new Response(sentinel, { status, headers: { "Retry-After": "3" } }),
      },
    );
    const page = await adapter.searchPage(query, baseCtx);
    assert.equal(page.errors[0].code, code);
    if (status === 429) assert.equal(page.errors[0].retryAfterMs, 3000);
    assert.ok(!JSON.stringify(page).includes(sentinel));
  }
});

test("thejobsapi omits empty titles for a remote-only sample search", async () => {
  let params;
  const adapter = createTheJobsApiProvider(
    { sandbox: true },
    {
      now,
      fetch: async (url) => {
        params = new URL(url).searchParams;
        return Response.json(load("thejobsapi"));
      },
    },
  );
  await adapter.searchPage({ text: "", filters: { remote: true } }, baseCtx);
  assert.equal(params.has("title"), false);
  assert.equal(params.get("remote"), "true");
});
