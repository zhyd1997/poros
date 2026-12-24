import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerLogEntry } from "../src/types.js";
import {
  TOKEN_VALID,
  makeBindings,
} from "./mcp-transport-and-diagnostics-helpers.js";

describe("apps/mcp-worker v0.3.2 Service Binding transport and sanitized diagnostics (3)", () => {
  it("emits single sanitized diagnostic log per failure category without leaking secrets, bodies, or fabricated upstream statuses", async () => {
    const secretInBody = "super-sensitive-upstream-body-leak-" + TOKEN_VALID;

    const scenarios: {
      name: string;
      fetchImpl: typeof fetch;
      expectedStatus: number;
      expectedCode: string;
      expectedEvent: string | readonly string[];
      expectedFailureKind: string;
      expectedUpstreamStatus: number | undefined;
      expectedGatewayRequestId: string | undefined;
      requestDeadlineMs?: number;
      cancelAfterMs?: number;
    }[] = [
      {
        name: "transport/network error",
        fetchImpl: async () => {
          throw new TypeError(`connect ECONNREFUSED ${secretInBody}`);
        },
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "transport_error",
        expectedUpstreamStatus: undefined,
        expectedGatewayRequestId: undefined,
      },
      {
        name: "Cloudflare infra error (error code 1042)",
        fetchImpl: async () =>
          new Response(`error code: 1042 ${secretInBody}`, {
            status: 522,
            headers: {
              "Content-Type": "text/plain",
              "CF-Ray": "8deadbeef-SJC",
            },
          }),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "cloudflare_infra_error",
        expectedUpstreamStatus: 522,
        expectedGatewayRequestId: undefined,
      },
      {
        name: "Gateway HTTP 503 error envelope",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              requestId: "gw-err-503",
              error: {
                code: "PROVIDER_UNAVAILABLE",
                message: `Unavailable ${secretInBody}`,
                retryable: true,
                source: "gateway",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            {
              status: 503,
              headers: {
                "Content-Type": "application/json",
                "X-Request-Id": "gw-err-503",
              },
            },
          ),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "gateway_http_error",
        expectedUpstreamStatus: 503,
        expectedGatewayRequestId: "gw-err-503",
      },
      {
        name: "non-JSON 200 response",
        fetchImpl: async () =>
          new Response(`<html>${secretInBody}</html>`, {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "X-Request-Id": "gw-nonjson-200",
            },
          }),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "invalid_gateway_response",
        expectedUpstreamStatus: 200,
        expectedGatewayRequestId: "gw-nonjson-200",
      },
      {
        name: "invalid Gateway response schema",
        fetchImpl: async () =>
          new Response(JSON.stringify({ invalid: secretInBody }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "gw-schema-200",
            },
          }),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "schema_validation_failed",
        expectedUpstreamStatus: 200,
        expectedGatewayRequestId: "gw-schema-200",
      },
      {
        name: "authentication rejection (401)",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              requestId: "gw-auth-401",
              error: {
                code: "AUTHENTICATION_FAILED",
                message: "Authentication failed.",
                retryable: false,
                source: "gateway",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            {
              status: 401,
              headers: {
                "Content-Type": "application/json",
                "X-Request-Id": "gw-auth-401",
              },
            },
          ),
        expectedStatus: 401,
        expectedCode: "AUTHENTICATION_FAILED",
        expectedEvent: "mcp.auth.rejected",
        expectedFailureKind: "auth_rejected",
        expectedUpstreamStatus: 401,
        expectedGatewayRequestId: "gw-auth-401",
      },
      {
        name: "rate-limit rejection (429)",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              requestId: "gw-rl-429",
              error: {
                code: "RATE_LIMIT_EXCEEDED",
                message: "Rate limited.",
                retryable: true,
                retryAfterMs: 30_000,
                source: "gateway",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "30",
                "X-Request-Id": "gw-rl-429",
              },
            },
          ),
        expectedStatus: 429,
        expectedCode: "RATE_LIMIT_EXCEEDED",
        expectedEvent: "mcp.auth.gateway_rate_limited",
        expectedFailureKind: "rate_limited",
        expectedUpstreamStatus: 429,
        expectedGatewayRequestId: "gw-rl-429",
      },
      {
        name: "gateway timeout",
        fetchImpl: () => new Promise(() => {}),
        requestDeadlineMs: 120,
        expectedStatus: 504,
        expectedCode: "REQUEST_TIMEOUT",
        expectedEvent: ["mcp.auth.timeout", "mcp.auth.gateway_timeout"],
        expectedFailureKind: "timeout",
        expectedUpstreamStatus: undefined,
        expectedGatewayRequestId: undefined,
      },
      {
        name: "caller cancellation",
        fetchImpl: () => new Promise(() => {}),
        cancelAfterMs: 25,
        expectedStatus: 408,
        expectedCode: "REQUEST_CANCELLED",
        expectedEvent: "mcp.auth.cancelled",
        expectedFailureKind: "cancelled",
        expectedUpstreamStatus: undefined,
        expectedGatewayRequestId: undefined,
      },
    ];

    for (const s of scenarios) {
      const logs: McpWorkerLogEntry[] = [];
      const app = createMcpWorkerApp({
        gatewayFetch: s.fetchImpl,
        requestDeadlineMs: s.requestDeadlineMs,
        logSink: (entry) => logs.push(entry),
      });
      const bindings = makeBindings({
        MCP_GATEWAY_TRANSPORT: "http",
        MCP_GATEWAY_URL: "https://gateway.example.com",
        GATEWAY: undefined,
      });

      const controller = new AbortController();
      if (s.cancelAfterMs !== undefined) {
        setTimeout(
          () => controller.abort(new DOMException("Cancelled", "AbortError")),
          s.cancelAfterMs,
        );
      }

      const res = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN_VALID}`,
            "Content-Type": "application/json",
          },
          body: "{}",
          signal: controller.signal,
        }),
        bindings,
      );

      expect(res.status, s.name).toBe(s.expectedStatus);
      const rawResText = await res.text();
      expect(
        rawResText,
        `${s.name} response must not leak token`,
      ).not.toContain(TOKEN_VALID);
      expect(rawResText, `${s.name} response must not leak body`).not.toContain(
        "super-sensitive-upstream-body-leak",
      );

      const json = JSON.parse(rawResText) as { error: { code: string } };
      expect(json.error.code, s.name).toBe(s.expectedCode);

      // Exactly one structured log line per failed request (no duplicate logging).
      expect(logs, s.name).toHaveLength(1);
      const entry = logs[0]!;
      if (Array.isArray(s.expectedEvent)) {
        expect(s.expectedEvent, s.name).toContain(entry.event);
      } else {
        expect(entry.event, s.name).toBe(s.expectedEvent);
      }
      expect(entry.transport, s.name).toBe("http");
      expect(entry.failureKind, s.name).toBe(s.expectedFailureKind);
      expect(entry.upstreamStatus, s.name).toBe(s.expectedUpstreamStatus);
      expect(entry.gatewayRequestId, s.name).toBe(s.expectedGatewayRequestId);

      const serializedLog = JSON.stringify(entry);
      expect(serializedLog, `${s.name} log must not leak token`).not.toContain(
        TOKEN_VALID,
      );
      expect(serializedLog, `${s.name} log must not leak body`).not.toContain(
        "super-sensitive-upstream-body-leak",
      );
      expect(
        serializedLog,
        `${s.name} log must not leak gateway URL`,
      ).not.toContain("gateway.example.com");
    }
  });
});
