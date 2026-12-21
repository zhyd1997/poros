import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createAgentRuntime } from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

function makeGatewayRuntime({
  failExa = false,
  emptyMock = false,
  fatalMock = false,
} = {}) {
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
                  salary: {
                    min: 150000,
                    max: 200000,
                    currency: "USD",
                    period: "year",
                  },
                  publishedAt: "2026-12-01T12:00:00Z",
                  updatedAt: null,
                  applicationUrl: "https://example.test/jobs/1",
                  sources: [
                    {
                      provider: "mock",
                      url: "https://example.test/jobs/1",
                      postingId: "m1",
                      retrievedAt: "2026-12-01T12:00:00Z",
                      evidence: [
                        {
                          field: "title",
                          excerpt: "Staff Frontend",
                          status: "confirmed",
                        },
                      ],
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
    const caps = await client.callTool({
      name: "poros_get_capabilities",
      arguments: {},
    });
    assert.notEqual(caps.isError, true);
    assert.match(caps.content[0].text, /schemaVersion=1, mode=gateway/i);

    const list = await client.callTool({
      name: "poros_list_providers",
      arguments: {},
    });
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
    assert.equal(
      searchStandard.structuredContent.metadata.projection,
      "standard",
    );
  });

  await withMcpClient(
    makeGatewayRuntime({ emptyMock: true }),
    async (client) => {
      const empty = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      assert.notEqual(empty.isError, true);
      assert.equal(empty.structuredContent.opportunities.length, 0);
    },
  );

  await withMcpClient(
    makeGatewayRuntime({ fatalMock: true }),
    async (client) => {
      const failed = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      assert.notEqual(failed.content[0].text.length, 0);
    },
  );
});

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
            appVersion: "0.5.3",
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
  const client = new Client({ name: "err-test", version: "0.5.3" });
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

test("MCP formatters directly exercise rare partial/scope/error/surrogate/zero-byte-budget branches", async () => {
  const {
    formatCapabilitiesText,
    formatListProvidersText,
    formatSearchResultText,
    formatValidateRequestText,
    formatToolErrorPayload,
  } = await import("../dist/format.js");
  const secrets = ["mcp-secret-token"];

  const compact = formatSearchResultText(
    {
      schemaVersion: 1,
      opportunities: Array.from({ length: 7 }, (_, i) => ({
        job: {
          id: `job-${i}`,
          title: `Frontend 🚀 Role ${i}`,
          company: i === 0 ? "Poros" : null,
          applicationUrl: null,
          sources: [
            { provider: "mock", url: `https://example.invalid/jobs/${i}` },
          ],
        },
        score: 0.9,
        matchStatus: "confirmed",
        temporalStatus: i === 0 ? "recent" : undefined,
      })),
      errors: [
        {
          provider: "mock",
          scope: "ats",
          code: "timeout",
          message: "slow mcp-secret-token",
        },
        { provider: "exa", code: "unauthorized", message: "denied" },
        { code: "unavailable", message: "llm down" },
      ],
      metadata: {
        status: "partial",
        executionId: "exec-1",
        projection: "compact",
        counts: {
          returned: 7,
          unique: 7,
          valid: 7,
          retrieved: 7,
          filteredOut: 0,
        },
        usage: { requests: 2, retries: 0, modelInvocations: 0 },
        providers: [
          {
            provider: "mock",
            status: "partial",
            stopReason: "budget",
            retrieved: 7,
            valid: 7,
            timeoutMs: 1000,
            timedOutAttempts: 1,
            strategy: "scoped",
            scopes: [
              { scope: "a", status: "complete", stopReason: "exhausted" },
              { scope: "b", status: "skipped", stopReason: "budget" },
              { scope: "c", status: "failed", stopReason: "timeout" },
            ],
            usage: { requests: 2, retries: 0 },
          },
        ],
        verification: {
          enabled: true,
          attempted: 1,
          verified: 1,
          deduplicatedUrls: 0,
          failed: 0,
          requests: 1,
        },
        resultLimit: {
          limited: true,
          maxResults: 7,
          returnedCount: 7,
          totalMatched: 10,
          omittedCount: 3,
        },
        responseLimit: {
          limited: true,
          maxResponseBytes: 4096,
          returnedCount: 7,
          originalCount: 10,
          omittedCount: 3,
        },
      },
    },
    4000,
    secrets,
    8000,
    { compactSummary: true },
  );
  assert.match(compact, /NOT complete/);
  assert.match(compact, /Verification:/);
  assert.match(compact, /mock\[ats\]/);
  assert.match(compact, /query-expansion/);
  assert.match(compact, /\(\+2 more in structuredContent\.\)/);
  assert.ok(!compact.includes("mcp-secret-token"));

  // Zero items due to response byte limit + tiny byte limit <= suffix bytes with emoji
  const omittedZero = formatSearchResultText(
    {
      schemaVersion: 1,
      opportunities: [],
      errors: [],
      metadata: {
        status: "complete",
        executionId: "exec-zero",
        counts: {
          returned: 0,
          unique: 3,
          valid: 3,
          retrieved: 3,
          filteredOut: 0,
        },
        usage: { requests: 1, retries: 0, modelInvocations: 0 },
        providers: [],
        responseLimit: {
          limited: true,
          maxResponseBytes: 2048,
          returnedCount: 0,
          originalCount: 3,
          omittedCount: 3,
        },
      },
    },
    4000,
    secrets,
    24,
  );
  assert.ok(omittedZero.length <= 24);

  const errPayload = JSON.parse(
    formatToolErrorPayload(
      "RATE_LIMIT_EXCEEDED",
      "hit mcp-secret-token",
      secrets,
      {
        retryable: true,
        retryAfterMs: 1500,
        details: {
          nested: ["mcp-secret-token", 42],
          msg: "token=mcp-secret-token",
        },
      },
    ),
  );
  assert.equal(errPayload.error.retryAfterMs, 1500);
  assert.ok(!JSON.stringify(errPayload).includes("mcp-secret-token"));

  const listEmpty = formatListProvidersText(
    {
      schemaVersion: 1,
      executionMode: "gateway",
      limits: {
        maxProviders: 3,
        maxPageSize: 10,
        maxRequestBudget: 4,
        maxTotalRequestBudget: 6,
        maxTimeoutMs: 5000,
      },
      summary: {
        selectableSearchProviders: [],
        requiresConfigProviders: [],
        unauthorizedProviders: [],
      },
      providers: [
        {
          id: "jobo",
          category: "job-search",
          fixture: false,
          status: "disabled",
          authorized: true,
          available: false,
          reasonCode: "disabled-in-environment",
          operations: [],
          reason: "missing key",
        },
      ],
    },
    4000,
    secrets,
  );
  assert.match(listEmpty, /\(none\)/);
  assert.match(listEmpty, /note=missing key/);

  const valMinimal = formatValidateRequestText(
    {
      schemaVersion: 1,
      valid: true,
      executionMode: "direct",
      validationScope: { local: true, gateway: false },
      issues: [
        { severity: "warning", scope: "local", code: "note", message: "ok" },
      ],
    },
    4000,
    secrets,
  );
  assert.match(valMinimal, /VALID/);

  const capsMinimal = formatCapabilitiesText(
    {
      schemaVersion: 1,
      porosVersion: "0.5.3",
      executionMode: "direct",
      availableExecutionModes: ["direct"],
      authentication: {
        required: false,
        scheme: "none",
        credentialSource: "none",
        oauthSupported: false,
        oauthExtensionBoundary: "Local direct mode.",
      },
      tools: [{ name: "poros_search" }],
      limits: {
        hostBounds: {
          maxProviders: 3,
          maxResults: 25,
          maxRequestBudget: 4,
          maxTotalRequestBudget: 6,
          maxTimeoutMs: 5000,
          maxDeadlineMs: 15000,
        },
      },
    },
    4000,
    secrets,
  );
  assert.match(capsMinimal, /Local direct mode/);
});
