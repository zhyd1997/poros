import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { createAgentRuntime } from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

export const SENTINEL_QUERY = "SENTINEL_MCP_QUERY_71ab";

export function usage() {
  return {
    requests: 1,
    retries: 0,
    modelInvocations: 0,
    inputTokens: null,
    outputTokens: null,
    reportedCost: null,
    estimatedCost: null,
  };
}

export function opportunity(title) {
  return {
    title,
    language: "en",
    company: "Synthetic Labs",
    excerpt: "Remote TypeScript role.",
    locations: ["Remote"],
    remoteEligible: true,
    geoRestrictions: null,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-12-05T12:00:00Z",
    updatedAt: null,
    applicationUrl: "https://jobs.example.com/mock/1",
    visaSponsorship: null,
    timezones: ["UTC+0"],
    workingHourOverlap: null,
    seniority: "senior",
    fieldStates: {
      remoteEligible: "confirmed",
      candidateClassification: "confirmed",
    },
    sources: [
      {
        provider: "mock",
        url: "https://jobs.example.com/mock/1",
        postingId: "mock-1",
        retrievedAt: "2026-12-06T00:00:00Z",
        evidence: [
          {
            field: "remoteEligible",
            excerpt: "Remote",
            status: "confirmed",
          },
        ],
      },
    ],
  };
}

export function makeRuntime({ empty = false, fail = false } = {}) {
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
          return Response.json({
            apiVersion: "v1",
            contractVersion: "1.2.0",
            service: "poros-gateway",
            appVersion: "0.5.7",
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
            ],
          });
        }
        if (fail) {
          return Response.json(
            {
              requestId: "gw-fail-1",
              error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "Provider unavailable SENTINEL_ERROR_TEXT",
                retryable: true,
              },
            },
            { status: 503 },
          );
        }
        return Response.json({
          requestId: "gw-ok-1",
          provider: "mock",
          operation: "search",
          data: {
            opportunities: empty ? [] : [opportunity("Frontend Engineer")],
            nextCursor: null,
            errors: [],
            usage: usage(),
          },
          metadata: { durationMs: 8, quotaUnits: 1 },
        });
      },
    },
  });
}

export async function callTool(runtime, name, args, observer) {
  const handler = createMcpHandler(
    () =>
      createPorosMcpServer({
        runtime,
        onSearchComplete: observer,
        now: (() => {
          let current = 1_000;
          return () => {
            current += 7;
            return current;
          };
        })(),
      }),
    { legacy: "stateless", responseMode: "json", keepAliveMs: 0 },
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
  const client = new Client({ name: "search-diag", version: "0.5.7" });
  await client.connect(transport);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await handler.close();
  }
}

export function callSearch(runtime, args, observer) {
  return callTool(runtime, "poros_search", args, observer);
}
