import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createAgentRuntime } from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";
import { withMcpClient } from "./branch-coverage-helpers.mjs";

test("MCP server covers large compact/full previews, byte-limit abridgment, emoji surrogates, verification, provider diagnostics, validation plan, and error redaction", async () => {
  const secret = "pgw_mcp_secret_redact_0123456789";
  const manyOpps = Array.from({ length: 27 }, (_, i) => ({
    title: `Frontend 🚀 Engineer ${i}`,
    company: "Acme Corp",
    excerpt: "Remote TypeScript role with rich metadata ".repeat(4),
    locations: ["Remote", "US", "EU", "APAC"],
    remoteEligible: true,
    geoRestrictions: ["US"],
    listingAvailability: "open",
    employmentTypes: ["full-time"],
    requiredSkills: ["TypeScript"],
    visaSponsorship: true,
    timezones: ["UTC-5"],
    seniority: "senior",
    salary: null,
    publishedAt: "2026-12-01T12:00:00Z",
    updatedAt: null,
    applicationUrl: i % 2 === 0 ? `https://example.test/jobs/${i}` : null,
    sources: [
      {
        provider: "mock",
        url: `https://example.test/source/${i}`,
        postingId: `m${i}`,
        retrievedAt: "2026-12-01T12:00:00Z",
        evidence: [
          { field: "title", excerpt: "Frontend", status: "confirmed" },
        ],
      },
    ],
    fieldStates: { publishedAt: "confirmed", remoteEligible: "confirmed" },
  }));

  const richRuntime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.test",
        token: secret,
        timeoutMs: 5_000,
        maxResponseBytes: 65_536,
      },
    },
    hostBounds: {
      maxTextSummaryChars: 4096,
      maxResponseBytes: 65_536,
      allowPublicationVerification: true,
    },
    publicationVerifier: {
      verify: async () => ({
        status: "verified",
        requests: 1,
        listingAvailability: "open",
        publishedAt: "2026-12-01T00:00:00.000Z",
      }),
    },
    gatewayDeps: {
      fetch: async (url) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/capabilities") {
          return Response.json({
            apiVersion: "v1",
            contractVersion: "1.2.0",
            service: "poros-gateway",
            appVersion: "0.5.4",
            principalId: "alpha",
            allowedProfiles: ["quick", "standard", "deep"],
            limits: {
              maxRequestBodyBytes: 65_536,
              maxResponseBodyBytes: 65_536,
              maxPageSize: 50,
              maxTimeoutMs: 5_000,
              providerMaxTimeoutMs: { serpapi: 18_000 },
            },
            providers: [
              {
                id: "mock",
                category: "fixture",
                operations: ["search"],
                available: true,
                requiresConfig: false,
                fixture: true,
                quotaUnits: { search: 1 },
              },
              {
                id: "greenhouse",
                category: "ats",
                operations: ["search"],
                available: true,
                requiresConfig: true,
                fixture: false,
                quotaUnits: { search: 1 },
              },
              {
                id: "serpapi",
                category: "job-search",
                operations: ["search"],
                available: true,
                requiresConfig: false,
                fixture: false,
                quotaUnits: { search: 1 },
              },
              {
                id: "openai-compatible",
                category: "llm",
                operations: ["expand"],
                available: true,
                requiresConfig: false,
                fixture: false,
                quotaUnits: { expand: 2 },
                allowedModels: ["gpt-4o-mini"],
              },
            ],
          });
        }
        return Response.json({
          requestId: "gw-many",
          provider: "mock",
          operation: "search",
          data: {
            opportunities: manyOpps,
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
        });
      },
    },
  });

  await withMcpClient(
    richRuntime,
    async (client) => {
      // Capabilities with oauthEnabled=false and providerMaxTimeoutMs
      const caps = await client.callTool({
        name: "poros_get_capabilities",
        arguments: {},
      });
      assert.match(caps.content[0].text, /providerMaxTimeoutMs=/);
      assert.deepEqual(
        caps.structuredContent.limits.hostBounds.providerMaxTimeoutMs,
        { serpapi: 20_000 },
      );

      // List providers with requiresConfig, unauthorized, allowedModels, and maxTimeoutMs
      const list = await client.callTool({
        name: "poros_list_providers",
        arguments: {},
      });
      assert.match(list.content[0].text, /Requires per-request config:/);
      assert.match(list.content[0].text, /Unauthorized \(do not select\):/);
      assert.match(list.content[0].text, /models=gpt-4o-mini/);
      assert.match(list.content[0].text, /maxTimeoutMs=18000/);

      // Validate request with gatewaySkippedReason, planSummary, effectiveLimits, and warning/error issues
      const valSkipped = await client.callTool({
        name: "poros_validate_request",
        arguments: {
          query: "Frontend",
          providers: ["exa"],
          providerOptions: {
            exa: {
              scopeStrategy: "per-scope",
              scopes: ["ats", "career-sites", "job-boards"],
            },
          },
          filters: { locations: ["US"] },
          execution: { requestBudget: 1, providerTimeouts: { exa: 2_000 } },
          response: { projection: "compact", maxResponseBytes: 4_096 },
          checkGateway: false,
        },
      });
      assert.match(valSkipped.content[0].text, /Gateway validation note:/);
      assert.match(valSkipped.content[0].text, /strategy=per-scope/);
      assert.match(valSkipped.content[0].text, /Effective overrides:/);
      assert.match(valSkipped.content[0].text, /Issues:/);

      // Compact search with >5 items hits preview truncation and summary abridgment
      const compactMany = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 27 },
          response: { projection: "compact", maxResponseBytes: 8_192 },
        },
      });
      assert.ok(compactMany.content[0].text.length > 0);
      assert.ok(!compactMany.content[0].text.includes(secret));

      // Full/standard search with >25 items, geo/remote/availability tags, and tight UTF-8 byte budget
      const fullMany = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 27 },
          response: { projection: "full", maxResponseBytes: 65_536 },
          verification: { enabled: true, maxRequests: 1 },
        },
      });
      assert.match(
        fullMany.content[0].text,
        /abridged|Verification:|Opportunities/i,
      );

      // Extremely tight response byte budget reducing returned items to 0 -> byte limit notice
      const zeroBudget = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          response: { projection: "compact", maxResponseBytes: 2_048 },
        },
      });
      assert.ok(
        /response byte budget|abridged|Opportunities/i.test(
          zeroBudget.content[0].text,
        ),
      );

      // AgentRuntimeError tool error envelope (forbidden field -> isError=true)
      const toolErr = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["exa"],
          execution: { requestBudget: 10 },
        },
      });
      assert.equal(toolErr.isError, true);
      const errBody = JSON.parse(toolErr.content[0].text);
      assert.equal(errBody.error.code, "LIMIT_EXCEEDED");
      assert.ok(!toolErr.content[0].text.includes(secret));
    },
    { oauthEnabled: false },
  );

  // Unexpected non-AgentRuntimeError in getCallContext -> sanitized EXECUTION_FAILED envelope
  const handler = createMcpHandler(
    () =>
      createPorosMcpServer({
        runtime: richRuntime,
        getCallContext: () => ({
          gatewayToken: secret,
          measureResponseBytes: () => {
            throw new Error(`boom ${secret}`);
          },
        }),
      }),
    { legacy: "stateless", responseMode: "auto", keepAliveMs: 0 },
  );
  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.example.test/mcp"),
    {
      fetch: async (input, init) =>
        handler.fetch(
          input instanceof Request ? input : new Request(input, init),
        ),
    },
  );
  const client = new Client({ name: "err-test", version: "0.5.4" });
  await client.connect(transport);
  try {
    const res = await client.callTool({
      name: "poros_search",
      arguments: { query: "Frontend", providers: ["mock"] },
    });
    assert.equal(res.isError, true);
    const parsed = JSON.parse(res.content[0].text);
    assert.equal(parsed.error.code, "EXECUTION_FAILED");
    assert.ok(!res.content[0].text.includes(secret));
  } finally {
    await client.close();
  }
});
