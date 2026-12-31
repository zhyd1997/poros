import { describe, expect, it, vi } from "vitest";
import {
  classifyMcpLogLevel,
  emitMcpLog,
} from "../src/observability/logger.js";
import type { McpWorkerLogEntry } from "../src/types.js";

function entry(
  overrides: Partial<McpWorkerLogEntry> &
    Pick<McpWorkerLogEntry, "event" | "status">,
): McpWorkerLogEntry {
  return {
    requestId: "mcp_level_0001",
    durationMs: 3,
    ...overrides,
  };
}

describe("MCP Worker log severity and sink filtering", () => {
  it.each([
    ["mcp.rate_limit.principal", 429, "warn"],
    ["mcp.rate_limit.misconfigured", 500, "error"],
    ["mcp.rate_limit.unavailable", 503, "error"],
    ["mcp.oauth.rate_limit_unavailable", 503, "error"],
    ["mcp.oauth.rate_limited", 429, "warn"],
    ["mcp.auth.unauthorized", 401, "info"],
    ["mcp.handler.timeout", 504, "warn"],
  ] as const)("classifies %s/%s as %s", (event, status, level) => {
    expect(classifyMcpLogLevel(entry({ event, status }))).toBe(level);
  });

  it.each([
    ["silent", 0],
    ["error", 0],
    ["warn", 0],
    ["info", 1],
    ["debug", 1],
    ["not-a-level", 1],
  ] as const)(
    "honors POROS_LOG_LEVEL=%s for injected HTTP sinks",
    (level, expected) => {
      const logs: McpWorkerLogEntry[] = [];
      emitMcpLog(
        entry({ event: "mcp.request.completed", status: 200 }),
        (record) => logs.push(record),
        { MCP_ENV: "production", POROS_LOG_LEVEL: level },
      );
      expect(logs).toHaveLength(expected);
    },
  );

  it.each([
    {
      name: "success with gatewayRequestId",
      entry: entry({
        event: "mcp.request.completed",
        status: 200,
        gatewayRequestId: "gw_auth_success_0001",
        transport: "http",
      }),
      expected: "gw_auth_success_0001",
    },
    {
      name: "auth failure with gatewayRequestId",
      entry: entry({
        event: "mcp.auth.unauthorized",
        status: 401,
        gatewayRequestId: "gw_auth_fail_0001",
        transport: "http",
      }),
      expected: "gw_auth_fail_0001",
    },
    {
      name: "missing gatewayRequestId",
      entry: entry({
        event: "mcp.request.completed",
        status: 200,
        transport: "http",
      }),
      expected: undefined,
    },
    {
      name: "invalid gatewayRequestId",
      entry: entry({
        event: "mcp.request.completed",
        status: 200,
        gatewayRequestId: "bad id",
        transport: "http",
      }),
      expected: undefined,
    },
    {
      name: "service binding transport",
      entry: entry({
        event: "mcp.request.completed",
        status: 200,
        gatewayRequestId: "gw_sb_auth_0001",
        transport: "service-binding",
      }),
      expected: "gw_sb_auth_0001",
    },
    {
      name: "http transport",
      entry: entry({
        event: "mcp.request.completed",
        status: 200,
        gatewayRequestId: "gw_http_auth_0001",
        transport: "http",
      }),
      expected: "gw_http_auth_0001",
    },
  ] as const)(
    "preserves sanitized gatewayRequestId for $name",
    ({ entry: record, expected }) => {
      const sinkLogs: McpWorkerLogEntry[] = [];
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      try {
        emitMcpLog(record, undefined, {
          MCP_ENV: "production",
          POROS_LOG_LEVEL: "info",
        });
        const consoleRecord = info.mock.calls[0]?.[0] as
          | Record<string, unknown>
          | undefined;
        expect(consoleRecord?.gatewayRequestId).toBe(expected);
        emitMcpLog(record, (item) => sinkLogs.push(item), {
          MCP_ENV: "production",
          POROS_LOG_LEVEL: "info",
        });
        expect(sinkLogs[0]?.gatewayRequestId).toBe(expected);
        expect(info).toHaveBeenCalledTimes(1);
      } finally {
        info.mockRestore();
      }
    },
  );

  it("does not let event fields overwrite trusted gatewayRequestId", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const sinkLogs: McpWorkerLogEntry[] = [];
    try {
      emitMcpLog(
        entry({
          event: "mcp.request.completed",
          status: 200,
          gatewayRequestId: "gw_trusted_0001",
        }),
        (item) => sinkLogs.push(item),
        { MCP_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      expect(sinkLogs[0]?.gatewayRequestId).toBe("gw_trusted_0001");
      emitMcpLog(
        entry({
          event: "mcp.request.completed",
          status: 200,
          gatewayRequestId: "gw_trusted_0001",
        }),
        undefined,
        { MCP_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      const consoleRecord = info.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(consoleRecord.gatewayRequestId).toBe("gw_trusted_0001");
      expect(consoleRecord.requestId).toBe("mcp_level_0001");
    } finally {
      info.mockRestore();
    }
  });

  it("applies equivalent sanitization to console and injected sinks", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const sinkLogs: McpWorkerLogEntry[] = [];
    try {
      const dirty = {
        event: "Bad Event",
        requestId: "mcp_level_0001",
        status: 200,
        durationMs: Number.NaN,
        gatewayRequestId: "bad id",
        query: "SENTINEL_QUERY",
        extra: { nested: "SENTINEL_NESTED" },
      } as unknown as McpWorkerLogEntry;
      emitMcpLog(dirty, undefined, {
        MCP_ENV: "production",
        POROS_LOG_LEVEL: "info",
      });
      const consoleRecord = info.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(consoleRecord.event).toBe("log.invalid_event");
      expect(consoleRecord.gatewayRequestId).toBeUndefined();
      expect(consoleRecord.durationMs).toBe(0);
      expect(JSON.stringify(consoleRecord)).not.toContain("SENTINEL_QUERY");
      emitMcpLog(dirty, (item) => sinkLogs.push(item), {
        MCP_ENV: "production",
        POROS_LOG_LEVEL: "info",
      });
      expect(sinkLogs[0]?.event).toBe("log.invalid_event");
      expect(sinkLogs[0]?.gatewayRequestId).toBeUndefined();
      expect(JSON.stringify(sinkLogs)).not.toContain("SENTINEL_QUERY");
      expect(JSON.stringify(sinkLogs)).not.toContain("SENTINEL_NESTED");
    } finally {
      info.mockRestore();
    }
  });

  it("keeps the historical injected sink object and avoids console duplication", () => {
    const logs: McpWorkerLogEntry[] = [];
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      emitMcpLog(
        entry({ event: "mcp.request.completed", status: 200 }),
        (record) => logs.push(record),
        { MCP_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      expect(logs).toEqual([
        {
          event: "mcp.request.completed",
          requestId: "mcp_level_0001",
          status: 200,
          durationMs: 3,
        },
      ]);
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });
});
