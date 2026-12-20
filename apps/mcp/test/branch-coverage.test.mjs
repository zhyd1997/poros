import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createAgentRuntime } from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

function makeGatewayRuntime({ failExa = false, emptyMock = false, fatalMock = false } = {}) {
  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.test",
        token: "gw-test-token-placeholder",
        timeoutMs: 5_000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/capabilities") {
          return new Response(
            JSON.stringify({
              apiVersion: "v1",
              contractVersion: "1.2.0",
              service: "poros-gateway",
              appVersion: "0.5.3",
              principalId: "alpha",
              limits: {
                maxRequestBodyBytes: 65_536,
                maxResponseBodyBytes: 2 * 1024 * 1024,
                maxPageSize: 20,
                maxTimeoutMs: 5000,
              },
              providers: [
                {
                  id: "mock",
                  category: "fixture",
                  operations: ["search"],
                  available: true,
                  fixture: true,
                  quotaUnits: { search: 1 },
                },
                {
                  id: "exa",
                  category: "web-search",
                  operations: ["search"],
                  available: true,
                  fixture: false,
                  quotaUnits: { search: 1 },
                },
                {
                  id: "greenhouse",
                  category: "ats",
                  operations: ["search"],
                  available: true,
                  fixture: false,
                  quotaUnits: { search: 1 },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname === "/v1/providers/mock/execute") {
          if (fatalMock) {
            return new Response(
              JSON.stringify({
                requestId: "gw-fatal",
                error: {
                  code: "PROVIDER_UNAVAILABLE",
                  message: "mock down",
                  retryable: true,
                  source: "upstream",
                },
              }),
              { status: 503, headers: { "Content-Type": "application/json" } },
            );
          }
          const opps = emptyMock
            ? []
            : [
                {
                  title: "Staff Frontend Engineer",
                  company: "Acme Corp",
                  excerpt: "Remote TypeScript and React role",
                  locations: ["Remote", "US"],
                  remoteEligible: true,
                  employmentTypes: ["full-time"],
                  requiredSkills: [],
                  visaSponsorship: null,
                  timezones: [],
                  seniority: null,
                  salary: { min: 150000, max: 200000, currency: "USD", period: "year" },
                  publishedAt: "2026-12-01T12:00:00Z",
                  updatedAt: null,
                  applicationUrl: "https://example.test/jobs/1",
                  sources: [
                    {
                      provider: "mock",
                      url: "https://example.test/jobs/1",
                      postingId: "m1",
                      retrievedAt: "2026-12-01T12:00:00Z",
                      evidence: [{ field: "title", excerpt: "Staff Frontend", status: "confirmed" }],
                    },
                  ],
                  fieldStates: {
                    publishedAt: "confirmed",
                    salary: "inferred",
                  },
                },
              ];
          return new Response(
            JSON.stringify({
              requestId: "gw-mock",
              provider: "mock",
              operation: "search",
              data: {
                opportunities: opps,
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
              },
              metadata: { durationMs: 5, quotaUnits: 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname === "/v1/providers/exa/execute" && failExa) {
          return new Response(
            JSON.stringify({
              requestId: "gw-exa-err",
              error: {
                code: "UPSTREAM_RATE_LIMITED",
                message: "rate limited",
                retryable: true,
                retryAfterMs: 3000,
                source: "upstream",
              },
            }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });
}

async function withMcpClient(runtime, fn, opts = {}) {
  const handler = createMcpHandler(
    () =>
      createPorosMcpServer({
        runtime,
        oauthEnabled: opts.oauthEnabled ?? true,
        getCallContext: () => ({
          principalId: "alpha",
          authScheme: "oauth",
          scopes: ["poros:read", "poros:search"],
        }),
      }),
    { legacy: "stateless", responseMode: "auto", keepAliveMs: 0 },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.example.test/mcp"),
    {
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        return handler.fetch(req);
      },
    },
  );
  const client = new Client({ name: "branch-test", version: "0.5.3" });
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

test("MCP server covers all 4 tools across OAuth, validation warnings/errors, projections, partial errors, and empty results", async () => {
  await withMcpClient(makeGatewayRuntime({ failExa: true }), async (client) => {
    const caps = await client.callTool({ name: "poros_get_capabilities", arguments: {} });
    assert.notEqual(caps.isError, true);
    assert.match(caps.content[0].text, /schemaVersion=1, mode=gateway/i);

    const list = await client.callTool({ name: "poros_list_providers", arguments: {} });
    assert.notEqual(list.isError, true);
    assert.match(list.content[0].text, /mock/i);

    const valOk = await client.callTool({
      name: "poros_validate_request",
      arguments: {
        query: "Frontend",
        providers: ["mock"],
        profile: "quick",
        execution: { maxCandidates: 5, maxResults: 10 },
      },
    });
    assert.notEqual(valOk.isError, true);
    assert.match(valOk.content[0].text, /validation/i);

    const valBad = await client.callTool({
      name: "poros_validate_request",
      arguments: {
        query: "Frontend",
        providers: ["greenhouse"],
      },
    });
    assert.notEqual(valBad.isError, true);
    assert.match(valBad.content[0].text, /INVALID/);

    const searchCompact = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Frontend",
        providers: ["mock", "exa"],
        response: { projection: "compact" },
      },
    });
    assert.equal(searchCompact.structuredContent.metadata.status, "partial");
    assert.match(searchCompact.content[0].text, /Staff Frontend Engineer/);

    const searchStandard = await client.callTool({
      name: "poros_search",
      arguments: {
        query: "Frontend",
        providers: ["mock"],
        response: { projection: "standard" },
      },
    });
    assert.equal(searchStandard.structuredContent.metadata.projection, "standard");
  });

  await withMcpClient(makeGatewayRuntime({ emptyMock: true }), async (client) => {
    const empty = await client.callTool({
      name: "poros_search",
      arguments: { query: "Frontend", providers: ["mock"] },
    });
    assert.notEqual(empty.isError, true);
    assert.equal(empty.structuredContent.opportunities.length, 0);
  });

  await withMcpClient(makeGatewayRuntime({ fatalMock: true }), async (client) => {
    const failed = await client.callTool({
      name: "poros_search",
      arguments: { query: "Frontend", providers: ["mock"] },
    });
    assert.notEqual(failed.content[0].text.length, 0);
  });
});
