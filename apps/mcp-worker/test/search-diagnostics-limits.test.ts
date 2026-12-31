import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  SENTINEL_QUERY,
  SENTINEL_URL,
  createManySearchOpportunities,
  createSearchGatewayResponse,
} from "./search-diagnostics-fixtures.js";
import { collectLogs } from "./search-diagnostics-helpers.js";
import {
  TOKEN_A,
  createFakeGateway,
  createWorkerClient,
  workerBindings,
} from "./mcp-worker-helpers.js";

function createLimitedGatewayApp(logs: ReturnType<typeof collectLogs>) {
  const gateway = createFakeGateway({
    onExecute: () =>
      createSearchGatewayResponse({
        requestId: "gw-many-1",
        opportunities: createManySearchOpportunities(6),
      }),
  });
  return createMcpWorkerApp({
    gatewayFetch: gateway.fetchImpl,
    searchLogSink: logs.sink,
  });
}

describe("MCP Worker search diagnostic limits", () => {
  it("records a result-count limit without a response-byte limit", async () => {
    const search = collectLogs();
    const app = createLimitedGatewayApp(search);
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "debug" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const limited = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 2 },
        },
      });
      expect(limited.isError, JSON.stringify(limited)).not.toBe(true);
      const terminals = search.logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.resultLimited).toBe(true);
      expect(terminals[0]?.responseLimited).toBe(false);
      const structured = limited.structuredContent as {
        metadata: { counts: { returned: number } };
        opportunities: unknown[];
      };
      expect(terminals[0]?.returned).toBe(structured.metadata.counts.returned);
      expect(structured.opportunities.length).toBe(
        structured.metadata.counts.returned,
      );
      expect(JSON.stringify(search.logs)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(search.logs)).not.toContain(SENTINEL_URL);
    } finally {
      await client.close();
    }
  });

  it("records a response-byte limit without a result-count limit", async () => {
    const search = collectLogs();
    const app = createLimitedGatewayApp(search);
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "debug" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const byteLimited = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          response: { maxResponseBytes: 4096, projection: "compact" },
        },
      });
      expect(byteLimited.isError, JSON.stringify(byteLimited)).not.toBe(true);
      const terminals = search.logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.responseLimited).toBe(true);
      expect(JSON.stringify(search.logs)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(search.logs)).not.toContain(SENTINEL_URL);
    } finally {
      await client.close();
    }
  });

  it("records result and response limits together with one terminal event", async () => {
    const search = collectLogs();
    const app = createLimitedGatewayApp(search);
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "debug" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const bothLimited = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 4 },
          response: { maxResponseBytes: 2800, projection: "compact" },
        },
      });
      expect(bothLimited.isError, JSON.stringify(bothLimited)).not.toBe(true);
      const terminals = search.logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.resultLimited).toBe(true);
      expect(terminals[0]?.responseLimited).toBe(true);
    } finally {
      await client.close();
    }
  });
});
