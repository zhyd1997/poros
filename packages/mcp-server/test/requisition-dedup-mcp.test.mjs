import assert from "node:assert/strict";
import test from "node:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  createAgentRuntime,
  projectedSearchResultSchema,
} from "@workspace/agent-runtime";
import { canonicalPostingUrl } from "@workspace/core";
import { createPorosMcpServer } from "../dist/server.js";

const REF_ISO = "2026-12-02T12:00:00Z";
const REF_MS = Date.parse(REF_ISO);
const PUBLISHED_ISO = "2026-12-01T09:00:00Z";

const fixedClock = {
  now: () => REF_MS,
  monotonic: () => 0,
  random: () => 0,
  schedule: () => () => {},
};

const emptyUsage = {
  requests: 1,
  retries: 0,
  modelInvocations: 0,
  inputTokens: null,
  outputTokens: null,
  reportedCost: null,
  estimatedCost: null,
};

function buildSyntheticGatewayOpportunities() {
  const base = {
    title: "Senior Systems Engineer",
    language: "en",
    company: "Synthetic Systems",
    remoteEligible: false,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript", "Distributed Systems"],
    publishedAt: PUBLISHED_ISO,
    updatedAt: null,
    visaSponsorship: null,
    timezones: null,
    workingHourOverlap: null,
    seniority: "senior",
  };

  const recordA = {
    ...base,
    excerpt: "Corporate career portal posting for R123 in London.",
    locations: ["London"],
    applicationUrl: "https://apply.synthetic.example/jobs/apply-pa-1001",
    sources: [
      {
        provider: "jobpostings",
        postingId: "pa-1001",
        employerRequisitionId: "R123",
        url: "https://careers.synthetic.example/jobs/pa-1001",
        retrievedAt: REF_ISO,
        evidence: [
          {
            field: "first_seen_at",
            excerpt: "2026-12-01T09:05:00Z",
            status: "confirmed",
          },
          { field: "location_raw", excerpt: "London", status: "confirmed" },
        ],
      },
    ],
  };

  const recordB = {
    ...base,
    excerpt: "External ATS feed posting for R123 in City of London.",
    locations: ["London, London, City of, United Kingdom"],
    applicationUrl:
      "https://apply-ats.synthetic.example/postings/apply-pb-2002",
    sources: [
      {
        provider: "jobo",
        postingId: "pb-2002",
        employerRequisitionId: "R123",
        url: "https://talent.synthetic-ats.example/postings/pb-2002",
        retrievedAt: REF_ISO,
        evidence: [
          {
            field: "indexed_at",
            excerpt: "2026-12-01T10:00:00Z",
            status: "confirmed",
          },
          {
            field: "location_raw",
            excerpt: "London, London, City of, United Kingdom",
            status: "confirmed",
          },
        ],
      },
    ],
  };

  const recordC = {
    ...base,
    excerpt: "Separate requisition R124 in London.",
    locations: ["London"],
    applicationUrl: "https://apply.synthetic.example/jobs/apply-pa-1002",
    sources: [
      {
        provider: "jobpostings",
        postingId: "pa-1002",
        employerRequisitionId: "R124",
        url: "https://careers.synthetic.example/jobs/pa-1002",
        retrievedAt: REF_ISO,
        evidence: [
          {
            field: "first_seen_at",
            excerpt: "2026-12-01T11:00:00Z",
            status: "confirmed",
          },
        ],
      },
    ],
  };

  return { recordA, recordB, recordC };
}

async function withMcpClient(runtime, fn) {
  const handler = createMcpHandler(() => createPorosMcpServer({ runtime }), {
    legacy: "stateless",
    responseMode: "auto",
    keepAliveMs: 0,
  });
  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.local/mcp"),
    {
      fetch: (input, init) => {
        const req =
          input instanceof Request ? input : new Request(String(input), init);
        return handler.fetch(req);
      },
    },
  );
  const client = new Client(
    { name: "mcp-req-dedup-test", version: "0.5.5" },
    { versionNegotiation: { mode: "auto" } },
  );
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
    await handler.close().catch(() => {});
  }
}

function runtimeFor(jobpostings, jobo) {
  return createAgentRuntime({
    clock: fixedClock,
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_synthetic_req_dedup_token_012345",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      now: () => REF_MS,
      fetch: async (url) => {
        const { pathname } = new URL(String(url));
        if (pathname === "/v1/providers/jobpostings/execute") {
          return Response.json({
            requestId: "gw-req-a",
            provider: "jobpostings",
            operation: "search",
            data: {
              opportunities: jobpostings,
              nextCursor: null,
              errors: [],
              usage: emptyUsage,
            },
            metadata: { durationMs: 4, quotaUnits: 1 },
          });
        }
        if (pathname === "/v1/providers/jobo/execute") {
          return Response.json({
            requestId: "gw-req-b",
            provider: "jobo",
            operation: "search",
            data: {
              opportunities: jobo,
              nextCursor: null,
              errors: [],
              usage: emptyUsage,
            },
            metadata: { durationMs: 4, quotaUnits: 1 },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });
}

async function checkSearch(scenario) {
  const { recordA, recordB, recordC } = buildSyntheticGatewayOpportunities();
  const allUrls = [recordA, recordB, recordC].flatMap((r) => [
    r.sources[0].url,
    r.applicationUrl,
  ]);
  assert.equal(new Set(allUrls.map(canonicalPostingUrl)).size, 6);

  if (scenario !== "distinct URLs") {
    // A and B have a strong application URL match.
    recordA.applicationUrl = recordB.applicationUrl = recordC.applicationUrl;
  }
  if (scenario === "disputed requisition" || scenario === "missing employer") {
    recordC.sources[0].employerRequisitionId = "R123";
    recordC.applicationUrl = "https://apply.synthetic.example/jobs/different";
  }
  if (scenario === "missing employer") {
    // B supplies only the company. C's R123 is the only scoped reference.
    recordA.company = null;
    delete recordB.sources[0].employerRequisitionId;
    // No provider-local posting conflict should mask a scope upgrade.
    recordC.sources[0].postingId = null;
  }
  const runtime = runtimeFor([recordA, recordC], [recordB]);
  await withMcpClient(runtime, async (client) => {
    let expectedMergedId = null;
    let expectedSingleId = null;
    for (const projection of ["compact", "standard", "full"]) {
      for (const providers of [
        ["jobpostings", "jobo"],
        ["jobo", "jobpostings"],
      ]) {
        const res = await client.callTool({
          name: "poros_search",
          arguments: {
            query: "Senior Systems Engineer",
            providers,
            response: { projection },
          },
        });
        assert.notEqual(res.isError, true);
        const parsed = projectedSearchResultSchema.parse(res.structuredContent);

        assert.equal(parsed.metadata.status, "complete");
        assert.equal(parsed.metadata.projection, projection);
        assert.deepEqual(parsed.metadata.counts, {
          retrieved: 3,
          valid: 3,
          unique: 2,
          filteredOut: 0,
          returned: 2,
        });
        assert.equal(parsed.opportunities.length, 2);

        const merged = parsed.opportunities.find(
          (o) => o.job.sources.length === 2,
        );
        const single = parsed.opportunities.find(
          (o) => o.job.sources.length === 1,
        );
        assert.ok(merged, `Missing merged A+B in ${projection}`);
        assert.ok(single, `Missing independent C in ${projection}`);

        assert.deepEqual(merged.job.sources.map((s) => s.url).sort(), [
          "https://careers.synthetic.example/jobs/pa-1001",
          "https://talent.synthetic-ats.example/postings/pb-2002",
        ]);
        assert.equal(
          single.job.sources[0].url,
          "https://careers.synthetic.example/jobs/pa-1002",
        );
        assert.deepEqual(merged.job.locations, [
          "London, London, City of, United Kingdom",
        ]);

        // Deterministic opportunity ID across projections and provider orderings
        assert.ok(merged.job.id?.startsWith("opp_"));
        assert.match(single.job.id, /^opp_[0-9a-f]{16}$/);
        assert.notEqual(merged.job.id, single.job.id);
        if (expectedSingleId === null) expectedSingleId = single.job.id;
        else assert.equal(single.job.id, expectedSingleId);
        assert.deepEqual(merged.job.sources.map((s) => s.postingId).sort(), [
          "pa-1001",
          "pb-2002",
        ]);
        assert.equal(
          single.job.sources[0].postingId ?? null,
          recordC.sources[0].postingId,
        );
        if (scenario === "shared URL")
          assert.equal(single.job.applicationUrl, merged.job.applicationUrl);
        if (projection === "compact") {
          for (const { job } of parsed.opportunities)
            for (const source of job.sources) {
              assert.equal("evidence" in source, false);
              assert.equal("employerRequisitionId" in source, false);
            }
        }
        if (expectedMergedId === null) expectedMergedId = merged.job.id;
        else assert.equal(merged.job.id, expectedMergedId);

        if (projection !== "compact") {
          for (const source of merged.job.sources) {
            const original =
              source.provider === "jobpostings" ? recordA : recordB;
            assert.equal(
              source.employerRequisitionId,
              original.sources[0].employerRequisitionId,
            );
            if (source.employerRequisitionId)
              assert.equal(
                source.requisitionScopeConfirmed,
                original.company !== null,
              );
          }
          assert.equal(
            single.job.sources[0].employerRequisitionId,
            recordC.sources[0].employerRequisitionId,
          );
          assert.deepEqual(
            single.job.sources[0].evidence,
            recordC.sources[0].evidence,
          );
          const excerpts = merged.job.sources.flatMap((s) =>
            s.evidence.map((e) => e.excerpt),
          );
          assert.ok(excerpts.includes("2026-12-01T09:05:00Z"));
          assert.ok(excerpts.includes("2026-12-01T10:00:00Z"));
          assert.ok(excerpts.includes("London"));
          assert.ok(
            excerpts.includes("London, London, City of, United Kingdom"),
          );
        }
      }
    }
  });
}

for (const scenario of [
  "distinct URLs",
  "shared URL",
  "disputed requisition",
  "missing employer",
]) {
  test(
    "poros_search preserves source membership and distinct stable IDs with " +
      scenario,
    () => checkSearch(scenario),
  );
}

for (const genericSource of [true, false]) {
  test(
    "poros_search keeps null posting IDs distinct with a shared generic " +
      (genericSource ? "source" : "application"),
    async () => {
      const landing = "https://acme.example/careers";
      const rows = ["Frontend Engineer", "Backend Engineer"].map((title, i) => {
        const { recordB: record } = buildSyntheticGatewayOpportunities();
        const url = "https://acme.example/jobs/" + (i ? "103" : "101");
        record.title = title;
        record.company = "Acme";
        record.excerpt = title;
        record.applicationUrl = genericSource ? url : landing;
        const [source] = record.sources;
        delete source.employerRequisitionId;
        source.url = genericSource ? landing : url;
        source.postingId = null;
        return record;
      });
      const ids = new Map();
      for (const input of [[rows[0]], [rows[1]], rows, rows.toReversed()]) {
        await withMcpClient(runtimeFor([], input), async (client) => {
          for (const projection of ["compact", "standard", "full"]) {
            const response = await client.callTool({
              name: "poros_search",
              arguments: {
                query: "Engineer",
                providers: ["jobo"],
                response: { projection },
              },
            });
            assert.notEqual(response.isError, true);
            const { metadata, opportunities } =
              projectedSearchResultSchema.parse(response.structuredContent);
            assert.equal(metadata.status, "complete");
            assert.equal(metadata.projection, projection);
            const n = input.length;
            assert.deepEqual(metadata.counts, {
              retrieved: n,
              valid: n,
              unique: n,
              filteredOut: 0,
              returned: n,
            });
            assert.equal(opportunities.length, n);
            assert.equal(new Set(opportunities.map((o) => o.job.id)).size, n);
            for (const original of input) {
              const { job } = opportunities.find(
                (o) => o.job.title === original.title,
              );
              assert.match(job.id, /^opp_[0-9a-f]{16}$/);
              if (!ids.has(job.title)) ids.set(job.title, job.id);
              assert.equal(job.id, ids.get(job.title));
              assert.equal(job.applicationUrl, original.applicationUrl);
              assert.equal(job.sources.length, 1);
              const [source] = job.sources;
              assert.equal(source.provider, "jobo");
              assert.equal(source.url, original.sources[0].url);
              assert.equal(source.postingId ?? null, null);
              if (projection === "compact")
                assert.equal("evidence" in source, false);
              else
                assert.deepEqual(source.evidence, original.sources[0].evidence);
            }
          }
        });
      }
    },
  );
}
