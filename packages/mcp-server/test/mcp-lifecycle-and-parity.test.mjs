import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  createAgentRuntime,
  executeAssembledSearch,
  utf8ByteLength,
} from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

function makeExaResponse(_scopeTag, urls) {
  return new Response(
    JSON.stringify({
      results: urls.map((u) => ({
        title: u.title,
        url: u.url,
        publishedDate: "2026-12-05T12:00:00.000Z",
        text: u.text,
      })),
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function makeFirecrawlResponse(urls) {
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        web: urls.map((u) => ({
          title: u.title,
          url: u.url,
          description: u.text,
        })),
      },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("MCP server fits oversized multilingual search results within wire byte ceiling and preserves usage without rerunning upstream", async () => {
  let executeCalls = 0;
  const opportunities = Array.from({ length: 10 }, (_, i) => ({
    title: `高级分布式系统工程师 #${i + 1}`,
    language: "zh",
    company: `云端合成科技 ${i + 1}`,
    excerpt: "远程全职岗位，负责高并发分布式架构设计与稳定性治理。".repeat(16),
    locations: ["Remote", "China"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["Go", "TypeScript", "Kubernetes"],
    publishedAt: "2026-12-05T12:00:00Z",
    updatedAt: null,
    applicationUrl: `https://jobs.example.com/zh-role/${i + 1}`,
    visaSponsorship: null,
    timezones: ["UTC+8"],
    workingHourOverlap: null,
    seniority: "senior",
    fieldStates: { remoteEligible: "confirmed" },
    sources: [
      {
        provider: "mock",
        url: `https://jobs.example.com/zh-role/${i + 1}`,
        postingId: `zh-role-${i + 1}`,
        retrievedAt: "2026-12-06T00:00:00Z",
        evidence: [
          {
            field: "remoteEligible",
            excerpt: "远程全职岗位",
            status: "confirmed",
          },
        ],
      },
    ],
  }));

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_mcp_fit_secret_token_0123456",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    hostBounds: {
      maxResponseBytes: 8192,
    },
    gatewayDeps: {
      fetch: async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/providers/mock/execute") {
          executeCalls++;
          return new Response(
            JSON.stringify({
              requestId: "gw-mcp-fit",
              provider: "mock",
              operation: "search",
              data: {
                opportunities,
                nextCursor: null,
                errors: [],
                usage: {
                  requests: 1,
                  retries: 0,
                  modelInvocations: 0,
                  inputTokens: null,
                  outputTokens: null,
                  reportedCost: { amount: 0.03, currency: "USD" },
                  estimatedCost: null,
                },
              },
              metadata: { durationMs: 8, quotaUnits: 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  const handler = createMcpHandler(() => createPorosMcpServer({ runtime }), {
    legacy: "stateless",
    responseMode: "auto",
    keepAliveMs: 0,
  });

  let lastRawWireBytes = 0;
  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.local/mcp"),
    {
      fetch: async (input, init) => {
        const req =
          input instanceof Request ? input : new Request(String(input), init);
        const res = await handler.fetch(req);
        const raw = new Uint8Array(await res.arrayBuffer());
        lastRawWireBytes = raw.byteLength;
        return new Response(raw, {
          status: res.status,
          headers: res.headers,
        });
      },
    },
  );
  const client = new Client(
    { name: "mcp-fit-test", version: "0.3.0" },
    { versionNegotiation: { mode: "auto" } },
  );

  try {
    await client.connect(transport);
    const res = await client.callTool({
      name: "poros_search",
      arguments: { query: "分布式系统工程师", providers: ["mock"] },
    });

    assert.notEqual(res.isError, true);
    assert.equal(executeCalls, 1);
    // Complete actual wire JSON-RPC response fits within hostBounds.maxResponseBytes!
    assert.ok(
      lastRawWireBytes <= 8192,
      `Expected wire bytes (${lastRawWireBytes}) <= 8192`,
    );

    const sc = res.structuredContent;
    assert.equal(sc.metadata.status, "complete");
    assert.equal(sc.metadata.usage.requests, 1);
    assert.equal(sc.metadata.responseLimit?.limited, true);
    assert.equal(sc.metadata.responseLimit?.originalCount, 10);
    assert.equal(
      sc.metadata.responseLimit?.returnedCount,
      sc.opportunities.length,
    );
    assert.equal(
      sc.metadata.responseLimit?.omittedCount,
      10 - sc.opportunities.length,
    );
    assert.ok(sc.opportunities.length > 0 && sc.opportunities.length < 10);

    const summaryText = res.content[0].text;
    assert.ok(summaryText.includes("Response output was limited"));
    assert.ok(summaryText.includes("Do NOT automatically rerun"));
  } finally {
    await client.close().catch(() => {});
    await handler.close().catch(() => {});
  }
});

test("MCP server returns bounded structured RESPONSE_TOO_LARGE error preserving usage when even 0 opportunities cannot fit", async () => {
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_tiny_ceiling_token_012345678",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    hostBounds: {
      maxResponseBytes: 4096,
    },
    gatewayDeps: {
      fetch: async () =>
        new Response(
          JSON.stringify({
            requestId: "gw-err-flood",
            provider: "mock",
            operation: "search",
            data: {
              opportunities: [],
              nextCursor: null,
              errors: Array.from({ length: 40 }, (_, i) => ({
                provider: "mock",
                code: "unavailable",
                message: `Provider diagnostic entry ${i}: ${"d".repeat(120)}`,
                retryable: false,
              })),
              usage: {
                requests: 1,
                retries: 0,
                modelInvocations: 0,
                inputTokens: null,
                outputTokens: null,
                reportedCost: null,
                estimatedCost: null,
              },
            },
            metadata: { durationMs: 5, quotaUnits: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    },
  });

  const handler = createMcpHandler(() => createPorosMcpServer({ runtime }), {
    legacy: "stateless",
    responseMode: "auto",
    keepAliveMs: 0,
  });
  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.local/mcp"),
    { fetch: (input, init) => handler.fetch(new Request(input, init)) },
  );
  const client = new Client(
    { name: "mcp-err-test", version: "0.3.0" },
    { versionNegotiation: { mode: "auto" } },
  );

  try {
    await client.connect(transport);
    const res = await client.callTool({
      name: "poros_search",
      arguments: { query: "Frontend", providers: ["mock"] },
    });
    assert.equal(res.isError, true);
    const payload = JSON.parse(res.content[0].text);
    assert.equal(payload.error.code, "RESPONSE_TOO_LARGE");
    assert.equal(payload.error.details.usage.requests, 1);
    assert.equal(payload.error.details.errorCount, 40);
    assert.ok(utf8ByteLength(res.content[0].text) < 4096);
  } finally {
    await client.close().catch(() => {});
    await handler.close().catch(() => {});
  }
});

test("multi-provider mocked HTTP parity across Direct executeAssembledSearch and MCP AgentRuntime (Exa & Firecrawl per-scope, dedupe, retries, partial failure, query expansion)", async () => {
  const sharedJobUrl = "https://boards.greenhouse.io/synth/jobs/101";
  const exaCommunityUrl = "https://news.ycombinator.com/item?id=420001";
  const firecrawlOnlyUrl = "https://careers.synth.example/jobs/303";

  let exaAttempts = 0;
  let firecrawlAttempts = 0;

  const createMockFetch = () => {
    let localExaCalls = 0;
    return async (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.exa.ai/")) {
        exaAttempts++;
        localExaCalls++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        // Simulate transient 503 on first attempt -> retried by Core
        if (localExaCalls === 1) {
          return new Response("Temporarily unavailable", { status: 503 });
        }
        const isCommunity = (body.includeDomains ?? []).some(
          (d) => d.includes("ycombinator") || d.includes("v2ex"),
        );
        if (isCommunity) {
          return makeExaResponse("community", [
            {
              title: "Hiring Senior TypeScript Engineer (Remote)",
              url: exaCommunityUrl,
              text: "We are hiring a remote full-time Senior TypeScript React engineer. Apply now.",
            },
          ]);
        }
        return makeExaResponse("ats", [
          {
            title: "Staff Frontend Engineer",
            url: sharedJobUrl,
            text: "Full-time remote Staff Frontend Engineer using TypeScript and React.",
          },
        ]);
      }

      if (url.startsWith("https://api.firecrawl.dev/")) {
        firecrawlAttempts++;
        const body = JSON.parse(String(init?.body ?? "{}"));
        const q = String(body.query ?? "");
        if (q.includes("greenhouse.io") || q.includes("lever.co")) {
          return makeFirecrawlResponse([
            {
              title: "Staff Frontend Engineer",
              url: sharedJobUrl,
              text: "Remote full-time Staff Frontend Engineer with TypeScript.",
            },
          ]);
        }
        return makeFirecrawlResponse([
          {
            title: "Frontend Platform Engineer",
            url: firecrawlOnlyUrl,
            text: "Remote full-time Frontend Platform Engineer.",
          },
        ]);
      }

      return new Response("Not found", { status: 404 });
    };
  };

  const env = {
    EXA_API_KEY: "exa_mock_key_0123456789",
    FIRECRAWL_API_KEY: "fc_mock_key_0123456789",
  };
  const providerOptions = {
    exa: { scopeStrategy: "per-scope", scopes: ["ats", "community"] },
    firecrawl: {
      scopeStrategy: "per-scope",
      scopes: ["ats", "career-sites"],
    },
  };
  const searchArgs = {
    query: "Frontend Engineer",
    providers: ["exa", "firecrawl"],
    providerOptions,
    execution: {
      requestBudget: 5,
      totalRequestBudget: 12,
      retries: 1,
      retryJitterRatio: 0,
    },
    llm: { provider: "mock", model: "demo" },
  };
  const fixedClock = {
    now: () => Date.parse("2026-12-06T00:00:00Z"),
    monotonic: () => performance.now(),
    schedule: (fn, ms) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    },
  };

  // Run 1: Shared CLI-style executeAssembledSearch
  const directResult = await executeAssembledSearch({
    request: { query: searchArgs.query },
    providers: searchArgs.providers,
    policy: searchArgs.execution,
    llm: searchArgs.llm,
    clock: fixedClock,
    assembly: {
      executionConfig: { mode: "direct" },
      providers: {
        exa: { enabled: true, options: providerOptions.exa },
        firecrawl: { enabled: true, options: providerOptions.firecrawl },
      },
      llm: { provider: "mock", model: "demo", queries: ["React Engineer"] },
      env,
      providerDeps: { fetch: createMockFetch() },
      selectedProviderIds: searchArgs.providers,
    },
  });

  // Run 2: AgentRuntime (MCP path) with equivalent effective inputs
  const runtime = createAgentRuntime({
    executionConfig: { mode: "direct" },
    directEnv: env,
    fixtureLlmQueries: { demo: ["React Engineer"] },
    providerDeps: { fetch: createMockFetch() },
    clock: fixedClock,
  });
  const mcpResult = await runtime.search(searchArgs);

  // Exact deterministic parity between CLI shared execution and MCP AgentRuntime
  assert.deepEqual(
    mcpResult.opportunities.map((o) => ({
      url: o.job.applicationUrl,
      score: o.score,
      providers: o.job.sources.map((s) => s.provider).sort(),
    })),
    directResult.opportunities.map((o) => ({
      url: o.job.applicationUrl,
      score: o.score,
      providers: o.job.sources.map((s) => s.provider).sort(),
    })),
  );
  assert.deepEqual(mcpResult.metadata.counts, directResult.metadata.counts);
  assert.equal(mcpResult.metadata.expansion?.status, "expanded");
  assert.equal(mcpResult.metadata.expansion?.additionalQueries, 1);

  // Deduplicated shared URL merged across Exa and Firecrawl
  const merged = mcpResult.opportunities.find(
    (o) => o.job.applicationUrl === sharedJobUrl,
  );
  assert.ok(merged, "Shared URL must be present and deduplicated");
  assert.deepEqual(
    [...new Set(merged.job.sources.map((s) => s.provider))].sort(),
    ["exa", "firecrawl"],
  );
  assert.ok(exaAttempts >= 4 && firecrawlAttempts >= 4);
  assert.ok(mcpResult.metadata.usage.retries >= 1);
});
