import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderRegistry,
  SearchEngine,
  classifyTemporalStatus,
  reconcilePublicationTemporal,
} from "../dist/index.js";
import {
  manualClock,
  makeJob,
} from "./v033-reliability-temporal-capabilities-helpers.mjs";

test("v0.3.3 Workstream C: relative publication evidence reconciliation, all 7 temporalStatus states, and bounded URL-deduplicated verification", async () => {
  const refIso = "2026-12-07T12:00:00.000Z";
  const refMs = Date.parse(refIso);

  // Relative phrases ("Just posted", "14 hours ago", "2 days ago", "30+ days ago", Chinese)
  const cases = [
    ["Just posted", "relative"],
    ["14 hours ago", "relative"],
    ["Posted 2 days ago", "relative"],
    ["30+ days ago", "approximate"],
    ["发布于 3小时前", "relative"],
  ];
  for (const [phrase, expectedPrecision] of cases) {
    const rec = reconcilePublicationTemporal(
      [
        makeJob({
          publishedAt: null,
          sources: [
            {
              provider: "serpapi",
              url: "https://jobs.example.com/rel",
              postingId: null,
              retrievedAt: refIso,
              evidence: [
                {
                  field: "relative_posted_at",
                  excerpt: phrase,
                  status: "inferred",
                },
              ],
            },
          ],
        }),
      ],
      refMs,
    );
    assert.equal(rec.publishedAt, null);
    assert.equal(rec.state, "inferred");
    assert.equal(rec.publishedWindow?.precision, expectedPrecision);
    assert.ok(rec.publishedWindow?.earliest || rec.publishedWindow?.latest);
  }

  // All 7 temporalStatus classifications
  const fromMs = Date.parse("2026-12-05T12:00:00.000Z");
  const untilMs = Date.parse("2026-12-07T12:00:00.000Z");
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-06T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
      },
      "confirmed",
      fromMs,
      untilMs,
    ),
    "verified-in-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-06T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
      },
      "inferred",
      fromMs,
      untilMs,
    ),
    "inferred-in-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "approximate",
        earliest: "2026-12-04T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
        originalText: "2 days ago",
      },
      "inferred",
      fromMs,
      untilMs,
    ),
    "possibly-in-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-01T12:00:00.000Z",
        latest: "2026-12-01T12:00:00.000Z",
      },
      "confirmed",
      fromMs,
      untilMs,
    ),
    "verified-outside-window",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-01T12:00:00.000Z",
        latest: "2026-12-01T12:00:00.000Z",
      },
      "inferred",
      fromMs,
      untilMs,
    ),
    "inferred-outside-window",
  );
  assert.equal(
    classifyTemporalStatus(
      { precision: "unknown", earliest: null, latest: null },
      "unknown",
      fromMs,
      untilMs,
    ),
    "unknown",
  );
  assert.equal(
    classifyTemporalStatus(
      {
        precision: "exact",
        earliest: "2026-12-06T12:00:00.000Z",
        latest: "2026-12-06T12:00:00.000Z",
      },
      "conflicting",
      fromMs,
      untilMs,
    ),
    "conflicting",
  );

  // Bounded, URL-deduplicated opt-in publication verification + resultLimit metadata
  const verifiedUrls = [];
  const registry = new ProviderRegistry();
  registry.register({
    id: "exa",
    capabilities: { pagination: false, filters: [] },
    async searchPage() {
      return {
        opportunities: [
          makeJob({
            title: "Engineer A",
            publishedAt: null,
            applicationUrl: "https://boards.example.com/a",
            sources: [
              {
                provider: "exa",
                url: "https://boards.example.com/a",
                postingId: "a",
                retrievedAt: refIso,
                evidence: [],
              },
            ],
          }),
          makeJob({
            title: "Engineer B (same URL)",
            publishedAt: null,
            applicationUrl: "https://boards.example.com/a",
            sources: [
              {
                provider: "exa",
                url: "https://boards.example.com/a",
                postingId: "b",
                retrievedAt: refIso,
                evidence: [],
              },
            ],
          }),
          makeJob({
            title: "Engineer C (outside window after verify)",
            publishedAt: null,
            applicationUrl: "https://boards.example.com/c",
            sources: [
              {
                provider: "exa",
                url: "https://boards.example.com/c",
                postingId: "c",
                retrievedAt: refIso,
                evidence: [],
              },
            ],
          }),
        ],
        nextCursor: null,
        errors: [],
        usage: {
          requests: 1,
          retries: 0,
          modelInvocations: 0,
          inputTokens: null,
          outputTokens: null,
          reportedCost: null,
          estimatedCost: null,
        },
      };
    },
  });

  const engine = new SearchEngine(registry, manualClock(refMs));
  const result = await engine.search(
    {
      query: "Engineer",
      filters: {
        publishedFrom: "2026-12-05T12:00:00.000Z",
        unknownPolicy: "include",
      },
    },
    {
      providers: ["exa"],
      policy: { maxResults: 1 },
      verification: { enabled: true, maxRequests: 3, timeoutMs: 2000 },
      publicationVerifier: {
        async verify(req) {
          verifiedUrls.push(req.url);
          if (req.url.endsWith("/a")) {
            return {
              status: "verified",
              requests: 1,
              publishedAt: "2026-12-07T08:00:00.000Z",
              publishedState: "confirmed",
              listingAvailability: "unknown",
              sourcePrecedence: "json-ld",
              evidence: [
                {
                  field: "published_at",
                  excerpt: "json_ld.datePosted=2026-12-07T08:00:00.000Z",
                  status: "confirmed",
                },
              ],
            };
          }
          return {
            status: "verified",
            requests: 1,
            publishedAt: "2026-11-01T08:00:00.000Z",
            publishedState: "confirmed",
            listingAvailability: "expired",
            sourcePrecedence: "json-ld",
          };
        },
      },
    },
  );

  // Deduplicated URL (/a appears on Engineer A + B -> only 1 fetch for /a, 1 for /c)
  assert.deepEqual(verifiedUrls.sort(), [
    "https://boards.example.com/a",
    "https://boards.example.com/c",
  ]);
  assert.equal(result.metadata.verification?.enabled, true);
  assert.equal(result.metadata.verification?.requests, 2);
  assert.equal(result.metadata.verification?.deduplicatedUrls, 1);
  assert.equal(result.metadata.verification?.verified, 3);
  // Engineer C was verified outside window and filtered out; A & B matched -> maxResults=1 produces resultLimit
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.opportunities[0]?.temporalStatus, "verified-in-window");
  assert.equal(result.metadata.resultLimit?.limited, true);
  assert.equal(result.metadata.resultLimit?.reason, "max-results");
  assert.equal(result.metadata.resultLimit?.maxResults, 1);
});
