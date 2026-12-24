import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerLogEntry } from "../src/types.js";
import {
  TOKEN_VALID,
  makeCapabilities,
  makeBindings,
} from "./mcp-transport-and-diagnostics-helpers.js";

describe("apps/mcp-worker v0.3.2 Service Binding transport and sanitized diagnostics (2)", () => {
  it("preserves backward-compatible HTTP transport when MCP_GATEWAY_TRANSPORT is unset or 'http'", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const seenUrls: string[] = [];
    const httpFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify(makeCapabilities("http-principal")), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": "gw-http-cap-1",
        },
      });
    };

    const app = createMcpWorkerApp({
      gatewayFetch: httpFetch,
      logSink: (entry) => logs.push(entry),
    });

    for (const rawTransport of [undefined, "http"]) {
      const bindings = makeBindings({
        MCP_GATEWAY_TRANSPORT: rawTransport,
        MCP_GATEWAY_URL: "https://gateway.example.com",
        GATEWAY: undefined,
      });
      const res = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "GET",
          headers: { Authorization: `Bearer ${TOKEN_VALID}` },
        }),
        bindings,
      );
      expect(res.status).toBe(405);
    }

    expect(seenUrls).toEqual([
      "https://gateway.example.com/v1/capabilities",
      "https://gateway.example.com/v1/capabilities",
    ]);
    expect(
      logs.every(
        (l) => l.transport === "http" && l.gatewayRequestId === "gw-http-cap-1",
      ),
    ).toBe(true);
  });
});
