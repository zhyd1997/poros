import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createAgentRuntime, utf8ByteLength } from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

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
