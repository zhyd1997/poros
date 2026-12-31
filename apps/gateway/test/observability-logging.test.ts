import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { gatewayErrorHttpStatus } from "@workspace/gateway-contracts";
import { createGatewayApp } from "../src/app.js";
import { emitGatewayLog } from "../src/observability/logger.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

const SENTINEL_QUERY = "SENTINEL_GATEWAY_QUERY_9f3a";
const SENTINEL_TOKEN = ACTIVE_TOKEN;

describe("Gateway structured logging", () => {
  it("keeps the historical injected sink contract on success and records correlation", async () => {
    const logs: Array<{ level: string; payload: Record<string, unknown> }> = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async () =>
        new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      logSink: (level, line) =>
        logs.push({
          level,
          payload: JSON.parse(line) as Record<string, unknown>,
        }),
    });

    const res = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "X-Correlation-Id": "mcp_req_corr_0001",
        },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const capabilities = logs.find(
      (entry) => entry.payload.event === "gateway.capabilities",
    );
    expect(capabilities?.level).toBe("info");
    expect(capabilities?.payload.requestId).toBeTruthy();
    expect(capabilities?.payload.correlationId).toBe("mcp_req_corr_0001");
    expect(JSON.stringify(logs)).not.toContain(SENTINEL_TOKEN);
  });

  it("records retryCount on failure when usage.retries is known", async () => {
    const logs: Record<string, unknown>[] = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async () =>
        new Response("upstream failed SENTINEL_GATEWAY_ERROR", { status: 503 }),
      logSink: (_level, line) =>
        logs.push(JSON.parse(line) as Record<string, unknown>),
    });

    const res = await app.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
          "X-Request-Id": "mcp_req_corr_0002",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: SENTINEL_QUERY },
            limit: 5,
            options: { boards: ["acme"] },
          },
        }),
      }),
      env,
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    const failure = logs.find(
      (entry) =>
        entry.event === "gateway.execute.upstream_error" ||
        entry.event === "gateway.error",
    );
    expect(failure).toBeTruthy();
    expect(failure?.correlationId).toBe("mcp_req_corr_0002");
    expect(typeof failure?.retryCount).toBe("number");
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(SENTINEL_QUERY);
    expect(serialized).not.toContain("SENTINEL_GATEWAY_ERROR");
    expect(serialized).not.toContain(SENTINEL_TOKEN);
  });

  it("maps timeout and rate-limit failures to warn while keeping the old sink levels", () => {
    const seen: Array<{ level: string; payload: Record<string, unknown> }> = [];
    emitGatewayLog(
      {
        event: "gateway.execute.upstream_error",
        requestId: "gw_timeout_0001",
        status: 504,
        errorCode: "PROVIDER_TIMEOUT",
        durationMs: 12,
        timeoutStage: "upstream_provider",
        timeoutMs: 120,
        retryCount: 1,
      },
      (level, line) =>
        seen.push({
          level,
          payload: JSON.parse(line) as Record<string, unknown>,
        }),
      { GATEWAY_ENV: "local", POROS_SERVICE: "poros-gateway" },
    );
    emitGatewayLog(
      {
        event: "gateway.rate_limit.principal",
        requestId: "gw_rate_0001",
        status: 429,
        errorCode: "RATE_LIMIT_EXCEEDED",
        durationMs: 3,
      },
      (level, line) =>
        seen.push({
          level,
          payload: JSON.parse(line) as Record<string, unknown>,
        }),
    );
    expect(seen).toHaveLength(2);
    expect(seen[0]?.level).toBe("info");
    expect(seen[0]?.payload.retryCount).toBe(1);
    expect(seen[1]?.level).toBe("info");
    expect(seen[1]?.payload.status).toBe(429);
  });

  it("writes one structured object to the default console sink", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      emitGatewayLog(
        {
          event: "gateway.execute",
          requestId: "gw_console_0001",
          status: 200,
          durationMs: 8,
          opportunityCount: 2,
        },
        undefined,
        {
          GATEWAY_ENV: "production",
          POROS_LOG_LEVEL: "info",
          POROS_SERVICE: "poros-gateway",
          POROS_VERSION: "0.5.6",
        },
      );
      expect(info).toHaveBeenCalledTimes(1);
      const record = info.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(typeof record).toBe("object");
      expect(record.event).toBe("gateway.execute");
      expect(record.service).toBe("poros-gateway");
      expect(record.level).toBe("info");
      expect(record.requestId).toBe("gw_console_0001");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  it.each([
    ["silent", 504, 0],
    ["error", 504, 0],
    ["warn", 504, 1],
    ["info", 200, 1],
    ["debug", 200, 1],
    ["not-a-level", 200, 1],
  ] as const)(
    "honors POROS_LOG_LEVEL=%s for injected sinks",
    (level, status, expected) => {
      const seen: string[] = [];
      emitGatewayLog(
        {
          event:
            status === 504
              ? "gateway.execute.upstream_error"
              : "gateway.execute",
          requestId: "gw_level_0001",
          status,
          durationMs: 4,
          ...(status === 504
            ? {
                errorCode: "PROVIDER_TIMEOUT",
                timeoutStage: "upstream_provider",
              }
            : {}),
        },
        (_sinkLevel, line) => seen.push(line),
        {
          GATEWAY_ENV: "production",
          POROS_LOG_LEVEL: level,
        },
      );
      expect(seen).toHaveLength(expected);
    },
  );

  it("does not write console output when an injected sink is used", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      emitGatewayLog(
        {
          event: "gateway.execute",
          requestId: "gw_sink_only_0001",
          status: 200,
          durationMs: 2,
        },
        () => {},
        { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it("does not produce an unhandled rejection when an async sink rejects", async () => {
    const seen: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      seen.push(reason);
    };
    const proc = globalThis as typeof globalThis & {
      process: {
        on: (event: string, listener: (reason: unknown) => void) => void;
        off: (event: string, listener: (reason: unknown) => void) => void;
      };
    };
    proc.process.on("unhandledRejection", onUnhandled);
    try {
      emitGatewayLog(
        {
          event: "gateway.execute",
          requestId: "gw_async_0001",
          status: 200,
          durationMs: 2,
        },
        async () => {
          throw new Error("async gateway sink failed");
        },
        { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen).toHaveLength(0);
    } finally {
      proc.process.off("unhandledRejection", onUnhandled);
    }
  });

  it.each([
    ["RATE_LIMIT_EXCEEDED", "warn", "warn"],
    ["QUOTA_EXCEEDED", "warn", "warn"],
    ["UPSTREAM_RATE_LIMITED", "warn", "warn"],
    ["PROVIDER_TIMEOUT", "warn", "warn"],
    ["UPSTREAM_CREDIT_EXHAUSTED", "error", "error"],
    ["UPSTREAM_INVALID_RESPONSE", "error", "error"],
    ["UPSTREAM_FAILURE", "error", "error"],
    ["PROVIDER_UNAVAILABLE", "error", "error"],
    ["INTERNAL_ERROR", "error", "error"],
  ] as const)(
    "classifies %s using the contract HTTP status",
    (errorCode, severity, consoleMethod) => {
      const status = gatewayErrorHttpStatus(errorCode);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const seen: Array<{ level: string; payload: Record<string, unknown> }> =
        [];
      try {
        emitGatewayLog(
          {
            event: "gateway.execute.upstream_error",
            requestId: "gw_class_0001",
            status,
            errorCode,
            durationMs: 5,
          },
          undefined,
          { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "info" },
        );
        const spy =
          consoleMethod === "warn"
            ? warn
            : consoleMethod === "error"
              ? error
              : info;
        expect(spy).toHaveBeenCalledTimes(1);
        const record = spy.mock.calls[0]?.[0] as Record<string, unknown>;
        expect(record.level).toBe(severity);
        expect(record.status).toBe(status);
        if (errorCode === "UPSTREAM_RATE_LIMITED") {
          expect(status).toBe(502);
          expect(error).not.toHaveBeenCalled();
        }
        emitGatewayLog(
          {
            event: "gateway.execute.upstream_error",
            requestId: "gw_class_0001",
            status,
            errorCode,
            durationMs: 5,
          },
          (level, line) =>
            seen.push({
              level,
              payload: JSON.parse(line) as Record<string, unknown>,
            }),
          { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "info" },
        );
        expect(seen[0]?.level).toBe(severity === "error" ? "error" : "info");
        expect(seen[0]?.payload.level).toBe(severity);
        expect(seen[0]?.payload.status).toBe(status);
      } finally {
        warn.mockRestore();
        error.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("suppresses UPSTREAM_RATE_LIMITED when POROS_LOG_LEVEL=error", () => {
    const seen: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      emitGatewayLog(
        {
          event: "gateway.execute.upstream_error",
          requestId: "gw_rate_suppress_0001",
          status: gatewayErrorHttpStatus("UPSTREAM_RATE_LIMITED"),
          errorCode: "UPSTREAM_RATE_LIMITED",
          durationMs: 4,
        },
        (_level, line) => seen.push(line),
        { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "error" },
      );
      expect(seen).toHaveLength(0);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("omits invalid correlation IDs from console and injected sinks", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const seen: Record<string, unknown>[] = [];
    try {
      emitGatewayLog(
        {
          event: "gateway.execute",
          requestId: "gw_corr_invalid_0001",
          correlationId: "bad id",
          status: 200,
          durationMs: 3.6,
        },
        undefined,
        { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      const consoleRecord = info.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(consoleRecord.correlationId).toBeUndefined();
      expect(consoleRecord.durationMs).toBe(4);
      emitGatewayLog(
        {
          event: "Bad Event",
          requestId: "gw_corr_invalid_0001",
          correlationId: "bad id",
          status: 200,
          durationMs: -4,
        },
        (_level, line) =>
          seen.push(JSON.parse(line) as Record<string, unknown>),
        { GATEWAY_ENV: "production", POROS_LOG_LEVEL: "info" },
      );
      expect(seen[0]?.correlationId).toBeUndefined();
      expect(seen[0]?.event).toBe("log.invalid_event");
      expect(seen[0]?.durationMs).toBe(0);
      expect(seen[0]?.query).toBeUndefined();
    } finally {
      info.mockRestore();
    }
  });

  it("does not change a successful response when the sink throws", async () => {
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      logSink: () => {
        throw new Error("sink exploded SENTINEL_SINK");
      },
    });
    const res = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + ACTIVE_TOKEN },
      }),
      env,
    );
    expect(res.status).toBe(200);
  });
});
