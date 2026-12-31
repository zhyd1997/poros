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
