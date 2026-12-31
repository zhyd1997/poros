import assert from "node:assert/strict";
import test from "node:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import {
  AgentRuntimeError,
  createAgentRuntime,
} from "@workspace/agent-runtime";
import { createPorosMcpServer } from "../dist/server.js";

const SENTINEL_QUERY = "SENTINEL_MCP_QUERY_71ab";

function usage() {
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

function opportunity(title) {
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

function makeRuntime({ empty = false, fail = false } = {}) {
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
            appVersion: "0.5.6",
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

async function callSearch(runtime, args, observer) {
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
  const client = new Client({ name: "search-diag", version: "0.5.6" });
  await client.connect(transport);
  try {
    return await client.callTool({ name: "poros_search", arguments: args });
  } finally {
    await client.close();
    await handler.close();
  }
}

test("emits one safe completion event for a successful explicit-provider search", async () => {
  const events = [];
  const result = await callSearch(
    makeRuntime(),
    { query: SENTINEL_QUERY, providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.notEqual(result.isError, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "completed");
  assert.equal(events[0].searchStatus, "complete");
  assert.equal(events[0].selectionMode, "explicit");
  assert.equal(events[0].profile, undefined);
  assert.equal(events[0].returned, 1);
  assert.equal(
    events[0].completedProviders +
      events[0].partialProviders +
      events[0].failedProviders +
      events[0].skippedProviders,
    events[0].providerCount,
  );
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes(SENTINEL_QUERY), false);
  assert.equal(serialized.includes("Frontend Engineer"), false);
});

test("zero-result complete searches still emit search completion data", async () => {
  const events = [];
  const result = await callSearch(
    makeRuntime({ empty: true }),
    { query: "no-matches", providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.opportunities.length, 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].searchStatus, "complete");
  assert.equal(events[0].returned, 0);
});

test("structured execution failures emit one failed diagnostic with result statistics", async () => {
  const events = [];
  const result = await callSearch(
    makeRuntime({ fail: true }),
    { query: SENTINEL_QUERY, providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.metadata.status, "failed");
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "failed");
  assert.equal(events[0].searchStatus, "failed");
  assert.equal(typeof events[0].executionId, "string");
  assert.equal(typeof events[0].providerCount, "number");
  assert.equal(typeof events[0].upstreamRequests, "number");
  assert.equal(JSON.stringify(events).includes("SENTINEL_ERROR_TEXT"), false);
});

test("runtime exceptions emit one failed diagnostic and keep the original error mapping", async () => {
  const events = [];
  const runtime = makeRuntime();
  runtime.search = async () => {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "SENTINEL_RUNTIME_ERROR",
      details: { query: SENTINEL_QUERY },
    });
  };
  const result = await callSearch(
    runtime,
    { query: SENTINEL_QUERY, providers: ["mock"] },
    (event) => events.push(event),
  );
  assert.equal(result.isError, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, "failed");
  assert.equal(events[0].errorCode, "INVALID_INPUT");
  assert.equal(events[0].executionId, undefined);
  assert.equal(events[0].returned, undefined);
  assert.equal(JSON.stringify(result).includes("INVALID_INPUT"), true);
  assert.equal(
    JSON.stringify(events).includes("SENTINEL_RUNTIME_ERROR"),
    false,
  );
  assert.equal(JSON.stringify(events).includes(SENTINEL_QUERY), false);
});

test("a rejecting observer does not replace the original runtime error", async () => {
  const runtime = makeRuntime();
  runtime.search = async () => {
    throw new AgentRuntimeError({
      code: "INVALID_INPUT",
      message: "SENTINEL_RUNTIME_ERROR",
    });
  };
  const result = await callSearch(
    runtime,
    { query: "Frontend", providers: ["mock"] },
    async () => {
      throw new Error("observer rejected SENTINEL_OBSERVER");
    },
  );
  assert.equal(result.isError, true);
  assert.equal(JSON.stringify(result).includes("INVALID_INPUT"), true);
  assert.equal(JSON.stringify(result).includes("SENTINEL_OBSERVER"), false);
});

test("rejecting observers do not produce unhandled rejections", async () => {
  const seen = [];
  const onUnhandled = (reason) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  try {
    const result = await callSearch(
      makeRuntime(),
      { query: "Frontend", providers: ["mock"] },
      async () => {
        throw new Error("observer rejected SENTINEL_OBSERVER");
      },
    );
    assert.notEqual(result.isError, true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(seen.length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("observer failures do not change a successful tool result", async () => {
  const result = await callSearch(
    makeRuntime(),
    { query: "Frontend", providers: ["mock"] },
    () => {
      throw new Error("observer failed SENTINEL_OBSERVER");
    },
  );
  assert.notEqual(result.isError, true);
  assert.equal(result.structuredContent.opportunities.length, 1);
});

test("local servers without a callback stay silent", async () => {
  const result = await callSearch(
    makeRuntime(),
    { query: "Frontend", providers: ["mock"] },
    undefined,
  );
  assert.notEqual(result.isError, true);
});

test("non-search tools do not emit search completion events", async () => {
  const events = [];
  const runtime = makeRuntime();
  const handler = createMcpHandler(
    () =>
      createPorosMcpServer({
        runtime,
        onSearchComplete: (event) => events.push(event),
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
  const client = new Client({ name: "search-diag", version: "0.5.6" });
  await client.connect(transport);
  try {
    const listed = await client.callTool({
      name: "poros_list_providers",
      arguments: {},
    });
    assert.notEqual(listed.isError, true);
    assert.equal(events.length, 0);
  } finally {
    await client.close();
    await handler.close();
  }
});
