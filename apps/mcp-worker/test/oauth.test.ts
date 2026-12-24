import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { McpWorkerLogEntry } from "../src/types.js";
import { tokenDiagnostics } from "../src/oauth-state.js";
import { emitMcpLog } from "../src/middleware/security.js";
import {
  presentedResourceMatches,
  redirectMatchesRegistration,
  serializeInlineScript,
} from "../src/oauth.js";
import { origin, resource, proof, app, bindings } from "./oauth-helpers.js";

describe("callback navigation", () => {
  it("accepts only the exact registered redirect with OAuth response parameters", () => {
    const registered = "https://agent.example/callback?audience=poros";
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?audience=poros&code=abc&state=s&iss=https%3A%2F%2Fporos.example",
        registered,
      ),
    ).toBe(true);
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?error=access_denied&state=s&iss=https%3A%2F%2Fporos.example&audience=poros",
        registered,
      ),
    ).toBe(true);
    for (const rejected of [
      "https://agent.example/callback?code=abc",
      "https://agent.example/callback/extra?audience=poros&code=abc",
      "https://agent.example.evil/callback?audience=poros&code=abc",
      "https://user:secret@agent.example/callback?audience=poros",
      "https://agent.example/callback?audience=poros&code=abc#frag",
      "http://agent.example/callback?audience=poros&code=abc",
      "https://agent.example/callback?audience=other&code=abc",
      "https://agent.example/callback?audience=poros&code=abc&extra=1",
      "https://agent.example/callback?audience=poros&code=abc&error=access_denied",
      "https://agent.example/callback?audience=poros&code=a&code=b",
      "https://agent.example/callback?audience=poros&state=1&state=2&code=abc",
      "javascript:alert(1)",
      "https://agent.example/callback?audience=poros&code=abc\r\nLocation: https://evil.example",
    ])
      expect(redirectMatchesRegistration(rejected, registered)).toBe(false);
  });

  it("compares registered non-OAuth query parameters as a multiset", () => {
    const registered =
      "https://agent.example/callback?audience=poros&tag=a&tag=b";
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?tag=b&audience=poros&tag=a&code=abc&state=s",
        registered,
      ),
    ).toBe(true);
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?audience=poros&tag=a&code=abc&state=s",
        registered,
      ),
    ).toBe(false);
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?audience=poros&tag=a&tag=a&code=abc&state=s",
        registered,
      ),
    ).toBe(false);
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?audience=poros&tag=a&tag=b&tag=c&code=abc",
        registered,
      ),
    ).toBe(false);
  });

  it("rejects malformed registered redirect URIs", () => {
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?code=abc",
        "https://user:secret@agent.example/callback",
      ),
    ).toBe(false);
    expect(
      redirectMatchesRegistration(
        "https://agent.example/callback?code=abc",
        "https://agent.example/callback#frag",
      ),
    ).toBe(false);
  });

  it("serializes script text without closing the element", () => {
    const source =
      "https://agent.example/callback?state=</script><script>&\u2028";
    const literal = serializeInlineScript(source);
    expect(literal).not.toContain("<");
    expect(literal).not.toContain(">");
    expect(JSON.parse(literal)).toBe(source);
  });
});

describe("presented resource", () => {
  it("requires the canonical public resource and allows loopback path matching", () => {
    expect(
      presentedResourceMatches("https://poros.example/mcp", resource),
    ).toBe(true);
    expect(
      presentedResourceMatches("https://poros.example/mcp/", resource),
    ).toBe(false);
    expect(
      presentedResourceMatches("https://other.example/mcp", resource),
    ).toBe(false);
    const local = "http://127.0.0.1:8787/mcp";
    expect(presentedResourceMatches("http://127.0.0.1:8788/mcp", local)).toBe(
      true,
    );
    expect(presentedResourceMatches("https://internal.local/mcp", local)).toBe(
      true,
    );
    expect(presentedResourceMatches("http://127.0.0.1:8788/other", local)).toBe(
      false,
    );
  });
});

describe("OAuth token diagnostics", () => {
  it("reports issuance only for a non-empty refresh token string", () => {
    expect(
      tokenDiagnostics({ refresh_token: "synthetic-refresh" }),
    ).toStrictEqual({ refreshTokenIssued: true });
    expect(tokenDiagnostics({})).toStrictEqual({ refreshTokenIssued: false });
    for (const refresh_token of ["", null, 1, true, ["unexpected"]]) {
      expect(tokenDiagnostics({ refresh_token })).toStrictEqual({
        refreshTokenIssued: false,
      });
    }
  });

  it("accepts finite nonnegative lifetimes without coercion or defaults", () => {
    for (const expires_in of [0, 321]) {
      expect(tokenDiagnostics({ expires_in }).accessTokenExpiresIn).toBe(
        expires_in,
      );
    }
    for (const expires_in of [-1, "900", null, NaN, Infinity, -Infinity]) {
      expect(tokenDiagnostics({ expires_in })).not.toHaveProperty(
        "accessTokenExpiresIn",
      );
    }
  });

  it.each([
    ["poros:read", false],
    ["poros:read poros:search", false],
    ["poros:read offline_access", true],
    ["poros:read poros:search offline_access", true],
    ["  poros:read\t offline_access\nporos:search  ", true],
    ["not_offline_access offline_access_extra OFFLINE_ACCESS", false],
  ] as const)("matches the exact granted scope in %j", (scope, granted) => {
    expect(tokenDiagnostics({ scope }).offlineAccessGranted).toBe(granted);
  });

  it("omits unknown values and preserves false and zero in structured logs", () => {
    const logs: McpWorkerLogEntry[] = [];
    const base = {
      event: "mcp.oauth.token.issued",
      requestId: "test",
      status: 200,
      durationMs: 1,
    };
    for (const scope of [null, 42, ["offline_access"], {}]) {
      const diagnostics = tokenDiagnostics({ scope, expires_in: "900" });
      expect(diagnostics).not.toHaveProperty("offlineAccessGranted");
      emitMcpLog({ ...base, ...diagnostics }, (entry) => logs.push(entry));
      expect(logs.at(-1)).toStrictEqual({ ...base, refreshTokenIssued: false });
    }
    const response = {
      access_token: "synthetic-access",
      refresh_token: "",
      scope: "poros:read",
      expires_in: 0,
    };
    emitMcpLog({ ...base, ...tokenDiagnostics(response) }, (entry) =>
      logs.push(entry),
    );
    expect(logs.at(-1)).toStrictEqual({
      ...base,
      refreshTokenIssued: false,
      accessTokenExpiresIn: 0,
      offlineAccessGranted: false,
    });
  });
});

describe("bearer mode", () => {
  it("keeps OAuth routes disabled and accepts the Gateway bearer token", async () => {
    const bearer = { ...bindings, MCP_AUTH_MODE: "bearer" };
    for (const path of [
      "/authorize",
      "/oauth/token",
      "/.well-known/oauth-authorization-server",
    ]) {
      const hidden = await app.request(
        origin + path,
        { method: "GET" },
        bearer,
        createExecutionContext(),
      );
      expect(hidden.status).toBe(404);
    }
    const initialized = await app.request(
      origin + "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + proof,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
          },
        }),
      },
      bearer,
      createExecutionContext(),
    );
    expect(initialized.status).toBe(200);
    const body = await initialized.text();
    expect(body).toContain("poros");
    expect(body).not.toContain(proof);
  });
});
