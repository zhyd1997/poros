import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createExaProvider,
  createGreenhouseProvider,
  environmentCredentialResolver,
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
test("Exa sends a single restricted search and preserves unknown fields", async () => {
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
        assert.equal(body.numResults, 100);
        assert.deepEqual(body.contents, { highlights: true });
        assert.ok(body.includeDomains.includes("jobs.lever.co"));
        return Response.json(load("exa"));
      },
    },
  );
  const page = await provider.searchPage(query, { ...ctx, limit: 101 });
  assert.equal(calls, 1);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.errors, []);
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

test("a small result limit still finds eligible postings later on the same board", async () => {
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
    { providers: ["greenhouse"], policy: { maxResults: 1, requestBudget: 2 } },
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
