import { describe, expect, it, vi } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import { SENTINEL_QUERY } from "./search-diagnostics-fixtures.js";
import {
  collectLogs,
  createCapturingClient,
  lastSearchHttp,
  searchEvents,
} from "./search-diagnostics-helpers.js";
import {
  TOKEN_A,
  createFakeGateway,
  createWorkerClient,
  workerBindings,
} from "./mcp-worker-helpers.js";

describe("MCP Worker search diagnostics", () => {
  it("records one complete search terminal event under HTTP 200", async () => {
    const search = collectLogs();
    const httpLogs = collectLogs();
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: httpLogs.sink,
      searchLogSink: search.sink,
    });
    const bindings = workerBindings({ POROS_LOG_LEVEL: "info" });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings,
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: SENTINEL_QUERY, providers: ["mock"] },
      });
      expect(res.isError).not.toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      expect(http.requestId).toBeTruthy();
      const structured = res.structuredContent as {
        metadata: { executionId: string; counts: { returned: number } };
      };
      expect(
        search.logs.find((entry) => entry.event === "search.completed")
          ?.executionId,
      ).toBe(structured.metadata.executionId);
      expect(
        search.logs.find((entry) => entry.event === "search.completed")
          ?.requestId,
      ).toBe(http.requestId);
      expect(
        httpLogs.logs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
      const terminals = search.logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.searchStatus).toBe("complete");
      expect(terminals[0]?.selectionMode).toBe("explicit");
      expect(terminals[0]?.profile).toBeUndefined();
      expect(terminals[0]?.returned).toBe(1);
      expect(terminals[0]?.requestId).toBeTruthy();
      expect(
        Number(terminals[0]?.completedProviders) +
          Number(terminals[0]?.partialProviders) +
          Number(terminals[0]?.failedProviders) +
          Number(terminals[0]?.skippedProviders),
      ).toBe(terminals[0]?.providerCount);
      expect(
        search.logs.filter(
          (entry) => entry.event === "search.provider.completed",
        ),
      ).toHaveLength(0);
      expect(JSON.stringify(search.logs)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(search.logs)).not.toContain(TOKEN_A);
    } finally {
      await client.close();
    }
  });

  it("does not emit search events for non-search tools", async () => {
    const search = collectLogs();
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      searchLogSink: search.sink,
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings(),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const listed = await client.callTool({
        name: "poros_list_providers",
        arguments: {},
      });
      expect(listed.isError).not.toBe(true);
      expect(searchEvents(search.logs)).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it("records a named profile and keeps HTTP logs on the same request id", async () => {
    const searchLogs = collectLogs();
    const httpLogs = collectLogs();
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: async (input, init) => {
        const response = await gateway.fetchImpl(input, init);
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname !== "/v1/capabilities") return response;
        const payload = (await response.json()) as Record<string, unknown>;
        return Response.json({
          ...payload,
          allowedProfiles: ["quick", "standard", "deep"],
        });
      },
      logSink: httpLogs.sink,
      searchLogSink: searchLogs.sink,
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", profile: "quick" },
      });
      expect(res.isError, JSON.stringify(res)).not.toBe(true);
      const terminals = searchLogs.logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.profile).toBe("quick");
      expect(terminals[0]?.selectionMode).toBeUndefined();
      expect(
        httpLogs.logs.some(
          (entry) => entry.requestId === terminals[0]?.requestId,
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("writes structured search objects to the default console sink", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      await client.callTool({
        name: "poros_search",
        arguments: { query: SENTINEL_QUERY, providers: ["mock"] },
      });
      const records = info.mock.calls
        .map((call) => call[0])
        .filter(
          (record) =>
            record &&
            typeof record === "object" &&
            (record as { event?: string }).event === "search.completed",
        );
      expect(records).toHaveLength(1);
      expect(JSON.stringify(info.mock.calls)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(debug.mock.calls)).not.toContain(SENTINEL_QUERY);
    } finally {
      info.mockRestore();
      debug.mockRestore();
      await client.close();
    }
  });
});
