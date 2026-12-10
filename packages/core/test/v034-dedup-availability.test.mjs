import assert from "node:assert/strict";
import test from "node:test";
import { ProviderRegistry, SearchEngine } from "@workspace/core";

const usage = {
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
};

function page(opportunities = []) {
  return {
    opportunities,
    nextCursor: null,
    errors: [],
    usage,
  };
}

function baseJob(provider, id, fields = {}) {
  return {
    title: "Staff TypeScript Engineer",
    company: "Acme",
    excerpt: "Build search systems.",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-01T00:00:00.000Z",
    applicationUrl: `https://boards.greenhouse.io/acme/jobs/${id}`,
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    sources: [
      {
        provider,
        postingId: id,
        url: `https://boards.greenhouse.io/acme/jobs/${id}`,
        retrievedAt: "2026-12-07T00:00:00.000Z",
        evidence: [],
      },
    ],
    ...fields,
  };
}

function setup(providers) {
  const registry = new ProviderRegistry();
  for (const [id, searchPage] of Object.entries(providers)) {
    registry.register({
      id,
      searchPage,
      capabilities: { pagination: false, filters: [] },
    });
  }
  return new SearchEngine(registry);
}

test("v0.3.4 dedup merges tracking-param variants and preserves independent sources", async () => {
  const engine = setup({
    greenhouse: async () =>
      page([
        baseJob("greenhouse", "100", {
          applicationUrl:
            "https://boards.greenhouse.io/acme/jobs/100?utm_source=linkedin&gh_src=abc",
          sources: [
            {
              provider: "greenhouse",
              postingId: "100",
              url: "https://boards.greenhouse.io/acme/jobs/100?utm_source=linkedin",
              retrievedAt: "2026-12-07T00:00:00.000Z",
              evidence: [],
            },
          ],
        }),
      ]),
    exa: async () =>
      page([
        baseJob("exa", "100", {
          applicationUrl: "https://boards.greenhouse.io/acme/jobs/100",
          sources: [
            {
              provider: "exa",
              postingId: null,
              url: "https://boards.greenhouse.io/acme/jobs/100?ref=exa",
              retrievedAt: "2026-12-07T00:00:01.000Z",
              evidence: [],
            },
          ],
        }),
      ]),
  });

  const result = await engine.search(
    { query: "TypeScript" },
    { providers: ["greenhouse", "exa"] },
  );
  assert.equal(result.opportunities.length, 1);
  const sources = result.opportunities[0].job.sources
    .map((s) => s.provider)
    .sort();
  assert.deepEqual(sources, ["exa", "greenhouse"]);
});

test("v0.3.4 does not merge distinct jobs that only share similar titles", async () => {
  const engine = setup({
    greenhouse: async () =>
      page([
        baseJob("greenhouse", "1", {
          title: "Staff Engineer",
          company: "Acme",
        }),
      ]),
    lever: async () =>
      page([
        baseJob("lever", "abc", {
          title: "Staff Engineer",
          company: "Beta Corp",
          applicationUrl: "https://jobs.lever.co/beta/abc",
          sources: [
            {
              provider: "lever",
              postingId: "abc",
              url: "https://jobs.lever.co/beta/abc",
              retrievedAt: "2026-12-07T00:00:00.000Z",
              evidence: [],
            },
          ],
        }),
      ]),
  });

  const result = await engine.search(
    { query: "Staff Engineer" },
    { providers: ["greenhouse", "lever"] },
  );
  assert.equal(result.opportunities.length, 2);
});

test("v0.3.4 reconciles conflicting listingAvailability with removed precedence", async () => {
  const engine = setup({
    greenhouse: async () =>
      page([
        baseJob("greenhouse", "55", {
          listingAvailability: "unknown",
        }),
      ]),
    exa: async () =>
      page([
        baseJob("exa", "55", {
          listingAvailability: "removed",
          sources: [
            {
              provider: "exa",
              postingId: null,
              url: "https://boards.greenhouse.io/acme/jobs/55",
              retrievedAt: "2026-12-07T00:00:01.000Z",
              evidence: [
                {
                  field: "listing_availability",
                  excerpt: "This job posting has been removed",
                  status: "confirmed",
                },
              ],
            },
          ],
        }),
      ]),
  });

  const result = await engine.search(
    { query: "TypeScript" },
    { providers: ["greenhouse", "exa"] },
  );
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.opportunities[0].job.listingAvailability, "removed");
});

function manualClock() {
  let now = 0;
  const timers = new Map();
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  return {
    now: () => Date.parse("2026-12-07T12:00:00.000Z") + now,
    monotonic: () => now,
    schedule(callback, ms) {
      const key = Symbol();
      timers.set(key, { at: now + ms, callback });
      return () => timers.delete(key);
    },
    async advance(ms) {
      const end = now + ms;
      for (;;) {
        await tick();
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > end) break;
        now = entry[1].at;
        timers.delete(entry[0]);
        entry[1].callback();
      }
      now = end;
      await tick();
    },
  };
}

test("v0.3.4 verification shares the non-resetting deadline and maxRequests budget", async () => {
  const time = manualClock();
  const verifyCalls = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "exa",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return page(
        [1, 2, 3, 4].map((id) =>
          baseJob("exa", String(id), {
            publishedAt: null,
            applicationUrl: `https://boards.greenhouse.io/acme/jobs/${id}`,
            sources: [
              {
                provider: "exa",
                postingId: String(id),
                url: `https://boards.greenhouse.io/acme/jobs/${id}`,
                retrievedAt: "2026-12-07T00:00:00.000Z",
                evidence: [],
              },
            ],
          }),
        ),
      );
    },
  });
  const engine = new SearchEngine(registry, time);

  const pending = engine.search(
    {
      query: "TypeScript",
      filters: {
        publishedFrom: "2026-12-01T00:00:00.000Z",
        unknownPolicy: "include",
      },
    },
    {
      providers: ["exa"],
      policy: { timeoutMs: 5_000, deadlineMs: 250, retries: 0 },
      verification: { enabled: true, maxRequests: 2, timeoutMs: 200 },
      publicationVerifier: {
        async verify(req) {
          verifyCalls.push(req.url);
          // Hang until aborted by remaining-deadline clamp / search deadline.
          await new Promise((_, reject) => {
            req.signal.addEventListener(
              "abort",
              () => reject(req.signal.reason ?? new Error("aborted")),
              { once: true },
            );
          });
          return {
            status: "failed",
            requests: 1,
            listingAvailability: "unknown",
            errorCode: "timeout",
          };
        },
      },
    },
  );

  await time.advance(80);
  await time.advance(200);
  const result = await pending;

  assert.ok(verifyCalls.length <= 2);
  assert.equal(result.metadata.verification?.enabled, true);
  assert.ok(
    result.metadata.verification?.stopReason === "deadline" ||
      result.metadata.verification?.stopReason === "budget" ||
      (result.metadata.verification?.failed ?? 0) > 0,
  );
  assert.ok((result.metadata.verification?.requests ?? 0) <= 2);
});
