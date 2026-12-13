import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  presentedResourceMatches,
  redirectMatchesRegistration,
  serializeInlineScript,
} from "../src/oauth.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";

const VALID_TOKEN = "pgw_mcp_sec_reg_valid_token_0123456789ab";

function createTestBindings(
  overrides: Partial<McpWorkerBindings> = {},
): McpWorkerBindings {
  const allowAll = {
    async limit() {
      return { success: true };
    },
  };
  return {
    ...env,
    MCP_ENV: "local",
    MCP_AUTH_MODE: "bearer",
    MCP_GATEWAY_TRANSPORT: "http",
    MCP_GATEWAY_URL: "http://127.0.0.1:8787",
    MCP_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
    MCP_ALLOWED_ORIGINS: "https://allowed.example",
    MCP_MAX_REQUEST_BODY_BYTES: "4096",
    MCP_MAX_RESPONSE_BODY_BYTES: "2097152",
    MCP_REQUEST_DEADLINE_MS: "10000",
    RL_MCP_PREAUTH: allowAll,
    RL_MCP_UNAUTHENTICATED: allowAll,
    RL_MCP_PRINCIPAL: allowAll,
    ...overrides,
  } as McpWorkerBindings;
}

describe("MCP Worker Security Regression Suite (v0.5.0)", () => {
  it("rejects Origin: null, cross-origin, subdomain-spoofed Origin, and credential query parameters fail-closed", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const app = createMcpWorkerApp({
      gatewayFetch: async () => new Response("{}", { status: 200 }),
      logSink: (entry) => logs.push(entry),
    });
    const bindings = createTestBindings();

    const hostileOrigins = [
      "null",
      "https://evil.example",
      "https://allowed.example.evil.com",
      "http://allowed.example",
      "not-even-a-url",
    ];
    for (const origin of hostileOrigins) {
      const res = await app.request(
        "https://mcp.example/mcp",
        {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${VALID_TOKEN}`,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
        },
        bindings,
      );
      expect(res.status, `Origin=${origin}`).toBe(403);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("ORIGIN_NOT_ALLOWED");
    }

    // Credential-like URL query params rejected with 400 on every route.
    for (const key of [
      "token",
      "api_key",
      "access_token",
      "refresh_token",
      "client_secret",
      "code_verifier",
    ]) {
      const res = await app.request(
        `https://mcp.example/mcp?${key}=secret-value-123`,
        { method: "GET" },
        bindings,
      );
      expect(res.status, `query param ${key}`).toBe(400);
    }

    // Secrets never leak into logs.
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(VALID_TOKEN);
    expect(serialized).not.toContain("secret-value-123");
  });

  it("rejects oversized request payloads and unsupported HTTP methods without dispatching provider execution", async () => {
    let executeCalls = 0;
    const app = createMcpWorkerApp({
      gatewayFetch: async (input) => {
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname === "/v1/capabilities") {
          return new Response(
            JSON.stringify({
              apiVersion: "v1",
              principalId: "sec-principal",
              providers: [],
              limits: {
                maxRequestBodyBytes: 65536,
                maxResponseBodyBytes: 2097152,
                maxPageSize: 50,
                maxTimeoutMs: 10000,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        executeCalls++;
        return new Response("{}", { status: 200 });
      },
    });
    const bindings = createTestBindings({
      MCP_MAX_REQUEST_BODY_BYTES: "4096",
    });

    // Oversized body > 4096 bytes rejected with 413 before MCP tool dispatch.
    const bigRes = await app.request(
      "https://mcp.example/mcp",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "poros_search",
            arguments: { query: "X".repeat(6000) },
          },
        }),
      },
      bindings,
    );
    expect(bigRes.status).toBe(413);
    expect(executeCalls).toBe(0);

    // Unsupported HTTP methods on /mcp are rejected cleanly.
    const deleteRes = await app.request(
      "https://mcp.example/mcp",
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      },
      bindings,
    );
    expect([404, 405]).toContain(deleteRes.status);
    const putRes = await app.request(
      "https://mcp.example/mcp",
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      },
      bindings,
    );
    expect([404, 405]).toContain(putRes.status);
  });

  it("blocks open redirect, javascript/http schemes, userinfo, fragments, unexpected callback params, and resource confusion", () => {
    const registered = "https://client.example/oauth/callback";
    const hostileCallbacks = [
      "http://evil.example/callback?code=abc",
      "javascript:alert(1)",
      "https://user:pass@client.example/oauth/callback?code=abc",
      "https://client.example/oauth/callback?code=abc#fragment",
      "https://evil.example/oauth/callback?code=abc&state=xyz",
      "https://client.example/oauth/callback?code=abc&state=xyz&evil=1",
      "https://client.example/oauth/callback?code=abc&error=access_denied",
    ];
    for (const candidate of hostileCallbacks) {
      expect(
        redirectMatchesRegistration(candidate, registered),
        candidate,
      ).toBe(false);
    }
    expect(
      redirectMatchesRegistration(
        "https://client.example/oauth/callback?code=abc&state=xyz",
        registered,
      ),
    ).toBe(true);

    // Public resource matching rejects mismatched host, path, or scheme.
    expect(
      presentedResourceMatches(
        "https://mcp.poros.example/mcp",
        "https://mcp.poros.example/mcp",
      ),
    ).toBe(true);
    expect(
      presentedResourceMatches(
        "https://mcp.poros.example/mcp",
        "https://evil.example/mcp",
      ),
    ).toBe(false);
    expect(
      presentedResourceMatches(
        "https://mcp.poros.example/mcp",
        "https://mcp.poros.example/other",
      ),
    ).toBe(false);

    // Inline script serialization escapes closing script tags safely.
    const serialized = serializeInlineScript(
      "</script><script>alert(1)</script>",
    );
    expect(serialized.toLowerCase()).not.toContain("</script");
  });

  it("rejects missing rate-limit bindings fail-closed with 500 instead of silently allowing traffic", async () => {
    const app = createMcpWorkerApp({
      gatewayFetch: async () => new Response("{}", { status: 200 }),
    });
    const brokenBindings = createTestBindings({
      RL_MCP_PREAUTH: undefined,
    });

    const res = await app.request(
      "https://mcp.example/mcp",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      },
      brokenBindings,
    );
    expect(res.status).toBe(500);
  });
});
