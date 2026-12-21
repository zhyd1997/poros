import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  presentedResourceMatches,
  redirectMatchesRegistration,
  serializeInlineScript,
} from "../src/oauth.js";
import { tokenDiagnostics } from "../src/oauth-state.js";

describe("MCP Worker OAuth & auth characterization", () => {
  it("preserves PR #42 tokenDiagnostics projection without leaking token values", () => {
    expect(
      tokenDiagnostics({
        refresh_token: "rt_secret_never_logged",
        expires_in: 900,
        scope: "poros:read poros:search offline_access",
      }),
    ).toEqual({
      refreshTokenIssued: true,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: true,
    });
    expect(
      tokenDiagnostics({
        expires_in: -1,
        scope: "poros:read",
      }),
    ).toEqual({
      refreshTokenIssued: false,
      offlineAccessGranted: false,
    });
  });

  it("preserves presentedResourceMatches for public and loopback issuers", () => {
    expect(
      presentedResourceMatches(
        "https://mcp.example/mcp",
        "https://mcp.example/mcp",
      ),
    ).toBe(true);
    expect(
      presentedResourceMatches(
        "https://other.example/mcp",
        "https://mcp.example/mcp",
      ),
    ).toBe(false);
    expect(
      presentedResourceMatches(
        "http://127.0.0.1:8788/mcp",
        "http://localhost:8787/mcp",
      ),
    ).toBe(true);
    expect(
      presentedResourceMatches(
        "http://127.0.0.1:8788/other",
        "http://localhost:8787/mcp",
      ),
    ).toBe(false);
  });

  it("preserves redirectMatchesRegistration and inline script escaping invariants", () => {
    const registered = "https://client.example/callback?tenant=acme";
    expect(
      redirectMatchesRegistration(
        "https://client.example/callback?tenant=acme&code=abc&state=xyz&iss=https%3A%2F%2Fmcp.example",
        registered,
      ),
    ).toBe(true);
    expect(
      redirectMatchesRegistration(
        "https://client.example/callback?tenant=acme&code=a&error=access_denied",
        registered,
      ),
    ).toBe(false);
    expect(
      redirectMatchesRegistration(
        "https://evil.example/callback?tenant=acme&code=abc",
        registered,
      ),
    ).toBe(false);
    expect(serializeInlineScript("</script>&\u2028\u2029")).toBe(
      '"\\u003c/script\\u003e\\u0026\\u2028\\u2029"',
    );
    expect(serializeInlineScript("<<>>&&")).toBe(
      '"\\u003c\\u003c\\u003e\\u003e\\u0026\\u0026"',
    );
    expect(serializeInlineScript("</script></script><!--<script>")).toBe(
      '"\\u003c/script\\u003e\\u003c/script\\u003e\\u003c!--\\u003cscript\\u003e"',
    );
    expect(serializeInlineScript("a&b&amp;&c")).toBe(
      '"a\\u0026b\\u0026amp;\\u0026c"',
    );
    expect(serializeInlineScript("a\u2028b\u2028c")).toBe(
      '"a\\u2028b\\u2028c"',
    );
    expect(serializeInlineScript("a\u2029b\u2029c")).toBe(
      '"a\\u2029b\\u2029c"',
    );
    const mixed = "</script>&\u2028<svg>\u2029&</script>";
    const serialized = serializeInlineScript(mixed);
    expect(serialized).toBe(
      '"\\u003c/script\\u003e\\u0026\\u2028\\u003csvg\\u003e\\u2029\\u0026\\u003c/script\\u003e"',
    );
    expect(JSON.parse(serialized)).toBe(mixed);
  });

  it("returns 405 with Allow: POST on GET/DELETE /mcp without invoking Gateway execute", async () => {
    let gatewayCalls = 0;
    const app = createMcpWorkerApp({
      gatewayFetch: async () => {
        gatewayCalls++;
        return Response.json({
          apiVersion: "v1",
          contractVersion: "1.2.0",
          principalId: "char-user",
          allowedProfiles: ["quick"],
          providers: [],
          limits: {
            maxRequestBodyBytes: 65536,
            maxResponseBodyBytes: 2097152,
            maxPageSize: 50,
            maxTimeoutMs: 10000,
          },
        });
      },
      logSink: () => {},
    });
    const res = await app.fetch(
      new Request("https://mcp.example/mcp", {
        method: "GET",
        headers: {
          authorization: "Bearer pgw_char_token_0123456789abcdef",
        },
      }),
      {
        MCP_AUTH_MODE: "bearer",
        MCP_GATEWAY_TRANSPORT: "http",
        MCP_GATEWAY_URL: "https://gateway.example",
        RL_MCP_PREAUTH: {
          limit: async () => ({ success: true }),
        },
        RL_MCP_UNAUTHENTICATED: {
          limit: async () => ({ success: true }),
        },
        RL_MCP_PRINCIPAL: {
          limit: async () => ({ success: true }),
        },
      },
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(gatewayCalls).toBe(1); // Only capabilities check in bearer mode
  });
});
