import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  SENTINEL_QUERY,
  createSearchGatewayResponse,
  createSearchOpportunity,
} from "./search-diagnostics-fixtures.js";
import {
  collectLogs,
  createCapturingClient,
  lastSearchHttp,
  searchEvents,
  terminalSearchEvents,
} from "./search-diagnostics-helpers.js";
import {
  TOKEN_A,
  TOKEN_B,
  createFakeGateway,
  createWorkerClient,
  workerBindings,
} from "./mcp-worker-helpers.js";

describe("MCP Worker search diagnostic failures", () => {
  it("shows business failure on HTTP 200 and locates abnormal providers at info", async () => {
    const search = collectLogs();
    const httpLogs = collectLogs();
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: httpLogs.sink,
      searchLogSink: search.sink,
    });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_B,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["exa"] },
      });
      expect(res.isError).not.toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      expect(http.requestId).toBeTruthy();
      const structured = res.structuredContent as {
        metadata: { status: string; executionId: string };
      };
      expect(structured.metadata.status).toBe("failed");
      const terminals = terminalSearchEvents(search.logs);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.event).toBe("search.failed");
      expect(terminals[0]?.searchStatus).toBe("failed");
      expect(terminals[0]?.level).toBe("error");
      expect(terminals[0]?.executionId).toBe(structured.metadata.executionId);
      expect(terminals[0]?.requestId).toBe(http.requestId);
      expect(
        httpLogs.logs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
      const providerLogs = search.logs.filter(
        (entry) => entry.event === "search.provider.completed",
      );
      expect(providerLogs).toHaveLength(1);
      expect(providerLogs[0]?.provider).toBe("exa");
      expect(providerLogs[0]?.level).toBe("warn");
      expect(providerLogs[0]?.executionId).toBe(
        structured.metadata.executionId,
      );
    } finally {
      await client.close();
    }
  });

  it("records a provider timeout partial search as warn", async () => {
    const search = collectLogs();
    const httpLogs = collectLogs();
    const gateway = createFakeGateway({
      onExecute: () =>
        createSearchGatewayResponse({
          requestId: "gw-timeout-1",
          opportunities: [
            createSearchOpportunity({
              title: "Timeout Partial Role",
              applicationUrl: "https://jobs.example.com/timeout-partial",
              postingId: "mock-timeout",
            }),
          ],
          nextCursor: "page-2",
          errors: [
            {
              provider: "mock",
              code: "timeout",
              message: "SENTINEL_TIMEOUT_MESSAGE",
              retryable: true,
            },
          ],
          durationMs: 12,
        }),
    });
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: httpLogs.sink,
      searchLogSink: search.sink,
    });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      expect(res.isError, JSON.stringify(res)).not.toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      expect(http.requestId).toBeTruthy();
      const structured = res.structuredContent as {
        metadata: { status: string; executionId?: string };
      };
      expect(structured.metadata.status).toBe("partial");
      const terminals = terminalSearchEvents(search.logs);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.event).toBe("search.completed");
      expect(terminals[0]?.level).toBe("warn");
      expect(terminals[0]?.requestId).toBe(http.requestId);
      if (structured.metadata.executionId) {
        expect(terminals[0]?.executionId).toBe(structured.metadata.executionId);
      }
      expect(
        httpLogs.logs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
      expect(
        search.logs.some(
          (entry) =>
            entry.event === "search.provider.completed" &&
            entry.level === "warn",
        ),
      ).toBe(true);
      expect(JSON.stringify(search.logs)).not.toContain(
        "SENTINEL_TIMEOUT_MESSAGE",
      );
    } finally {
      await client.close();
    }
  });

  it("records an MCP tool error on HTTP 200 with one failed diagnostic", async () => {
    const search = collectLogs();
    const httpLogs = collectLogs();
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: httpLogs.sink,
      searchLogSink: search.sink,
    });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["no-such-provider"] },
      });
      expect(res.isError).toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      const terminals = terminalSearchEvents(search.logs);
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.event).toBe("search.failed");
      expect(terminals[0]?.requestId).toBe(http.requestId);
      expect(typeof terminals[0]?.errorCode).toBe("string");
      expect(terminals[0]?.executionId).toBeUndefined();
      expect(
        httpLogs.logs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("does not emit search events for authentication rejection", async () => {
    const search = collectLogs();
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      searchLogSink: search.sink,
    });
    const unauthorized = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "poros_search",
            arguments: { query: SENTINEL_QUERY, providers: ["mock"] },
          },
        }),
      }),
      workerBindings(),
    );
    expect(unauthorized.status).toBe(401);
    expect(searchEvents(search.logs)).toHaveLength(0);
  });

  it("keeps tool results when the search sink throws", async () => {
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      searchLogSink: () => {
        throw new Error("search sink failed");
      },
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings(),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      expect(res.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  });
});
