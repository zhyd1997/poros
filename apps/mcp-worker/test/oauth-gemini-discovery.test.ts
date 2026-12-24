import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { McpWorkerLogEntry } from "../src/types.js";
import { origin, resource, app, bindings } from "./oauth-helpers.js";
import {
  withDelegationKeys,
  gatewayWithSearch,
  registerAndAuthorize,
  rpc,
} from "./oauth-gemini-helpers.js";

describe("Gemini-style OAuth discovery and scope recovery", () => {
  it("discovers read and search from protected-resource metadata and the initial challenge", async () => {
    const env = await withDelegationKeys({ ...bindings });
    const metadata = await app.request(
      origin + "/.well-known/oauth-protected-resource/mcp",
      undefined,
      env,
      createExecutionContext(),
    );
    expect(await metadata.json()).toMatchObject({
      scopes_supported: ["poros:read", "poros:search"],
    });
    const as = await app.request(
      origin + "/.well-known/oauth-authorization-server",
      undefined,
      env,
      createExecutionContext(),
    );
    expect(await as.json()).toMatchObject({
      scopes_supported: ["poros:read", "poros:search", "offline_access"],
    });
    const challengeResponse = await app.request(
      origin + "/mcp",
      { method: "POST" },
      env,
      createExecutionContext(),
    );
    expect(challengeResponse.status).toBe(401);
    const header = challengeResponse.headers.get("www-authenticate") ?? "";
    expect(header).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access"`,
    );
  });

  it.each([
    ["poros:read", false, false],
    ["poros:read poros:search", true, false],
    ["poros:read offline_access", false, true],
    ["poros:read poros:search offline_access", true, true],
  ] as const)("honors consent for %s", async (scope, search, offline) => {
    const executions = { value: 0 };
    const env = await withDelegationKeys({
      ...bindings,
      GATEWAY: gatewayWithSearch(executions),
    });
    const logs: McpWorkerLogEntry[] = [];
    const { html, tokens } = await registerAndAuthorize(env, scope, logs);
    expect(logs.filter((l) => l.route === "/oauth/token")).toMatchObject([
      {
        event: "mcp.oauth.token.issued",
        status: 200,
        oauthGrantType: "authorization_code",
        refreshTokenIssued: offline,
        accessTokenExpiresIn: tokens.expires_in,
        offlineAccessGranted: offline,
      },
    ]);
    expect(JSON.stringify(logs)).not.toMatch(
      /gemini-sim|code_verifier|authorization=|grant_type=|client_secret|code_challenge/,
    );
    expect(JSON.stringify(logs)).not.toContain(tokens.access_token);
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.scope).toBe(scope);
    expect(tokens.expires_in).toBe(900);
    if (offline) {
      expect(tokens.refresh_token).toBeTruthy();
      expect(html).toContain("new access tokens");
      expect(html).toContain("revoke");
    } else {
      expect(tokens).not.toHaveProperty("refresh_token");
      expect(html).not.toContain("offline_access");
      expect(html).not.toContain("Maintain connection");
    }
    const call = (method: string, params: object) =>
      rpc(env, tokens.access_token, method, params);
    const initialized = await call("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "scope-test", version: "1" },
    });
    expect(initialized.status).toBe(200);
    expect(await initialized.text()).toContain("serverInfo");
    expect(await (await call("tools/list", {})).text()).toContain(
      "poros_search",
    );
    const args = { query: "Platform Engineer", providers: ["mock"] };
    const validation = await call("tools/call", {
      name: "poros_validate_request",
      arguments: args,
    });
    expect(await validation.text()).toContain('"valid":true');
    const result = await call("tools/call", {
      name: "poros_search",
      arguments: args,
    });
    expect(result.status).toBe(search ? 200 : 403);
    expect(executions.value).toBe(search ? 1 : 0);
    if (search)
      expect(await result.text()).toContain("Synthetic Platform Engineer");
    else
      expect(result.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search", error="insufficient_scope"`,
      );
  });

  it("challenges only for read when a downscoped token lacks read access", async () => {
    const env = await withDelegationKeys({ ...bindings });
    const { tokens } = await registerAndAuthorize(
      env,
      "poros:read poros:search",
      undefined,
      "poros:search",
    );
    expect(tokens.scope).toBe("poros:search");
    const denied = await rpc(env, tokens.access_token, "tools/list", {});
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read", error="insufficient_scope"`,
    );
  });

  it("reports the effective token scope after downscoping at exchange", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const env = await withDelegationKeys({ ...bindings });
    const { tokens } = await registerAndAuthorize(
      env,
      "poros:read offline_access",
      logs,
      "poros:read",
    );
    expect(tokens.scope).toBe("poros:read");
    expect(tokens.refresh_token).toBeUndefined();
    expect(
      logs.find((l) => l.event === "mcp.oauth.token.issued"),
    ).toMatchObject({
      refreshTokenIssued: false,
      offlineAccessGranted: false,
    });
  });

  it("discovers a persistent connection and recovers from access expiry without new consent", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const executions = { value: 0 };
    const env = await withDelegationKeys({
      ...bindings,
      GATEWAY: gatewayWithSearch(executions),
    });
    const fetchLocal = (url: string, init?: RequestInit) =>
      app.request(url, init, env, createExecutionContext());
    const first = await fetchLocal(resource, { method: "POST" });
    expect(first.status).toBe(401);
    const header = first.headers.get("www-authenticate")!;
    const metadata = header.match(/resource_metadata="([^"]+)"/)![1]!;
    const scope = header.match(/scope="([^"]+)"/)![1]!;
    const protectedResource = await (
      await fetchLocal(metadata)
    ).json<{
      resource: string;
      authorization_servers: string[];
    }>();
    expect(protectedResource.resource).toBe(resource);
    const issuer = protectedResource.authorization_servers[0]!;
    expect(issuer).toBe(origin);
    const server = await (
      await fetchLocal(issuer + "/.well-known/oauth-authorization-server")
    ).json<{
      issuer: string;
      registration_endpoint: string;
      authorization_endpoint: string;
      token_endpoint: string;
      scopes_supported: string[];
    }>();
    expect(server).toMatchObject({
      issuer,
      registration_endpoint: issuer + "/oauth/register",
      authorization_endpoint: issuer + "/authorize",
      token_endpoint: issuer + "/oauth/token",
    });
    expect(server.scopes_supported).toEqual(
      expect.arrayContaining(scope.split(" ")),
    );
    const search = (token: string) =>
      rpc(env, token, "tools/call", {
        name: "poros_search",
        arguments: { query: "Platform Engineer", providers: ["mock"] },
      });

    // Keep real I/O timers while advancing the provider, ledger and Worker together.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { tokens, client, form } = await registerAndAuthorize(
        env,
        scope,
        logs,
      );
      expect(tokens.scope).toBe(scope);
      expect(tokens.refresh_token).toBeTruthy();
      expect(await (await search(tokens.access_token)).text()).toContain(
        "Synthetic Platform Engineer",
      );
      vi.setSystemTime(Date.now() + (tokens.expires_in + 1) * 1000);
      const expired = await search(tokens.access_token);
      expect(expired.status).toBe(401);
      expect(expired.headers.get("www-authenticate")).toContain(
        'error="invalid_token"',
      );
      expect(expired.headers.get("www-authenticate")).toBe(
        `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search", error="invalid_token"`,
      );
      expect(executions.value).toBe(1);
      const refreshed = await form(new URL(server.token_endpoint).pathname, {
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
        client_id: client,
        resource,
      });
      expect(refreshed.status).toBe(200);
      const next = await refreshed.json<{
        access_token: string;
        refresh_token: string;
        scope: string;
      }>();
      expect(next.scope).toBe(scope);
      expect(next.access_token).not.toBe(tokens.access_token);
      expect(next.refresh_token).toBeTruthy();
      expect(next.refresh_token).not.toBe(tokens.refresh_token);
      expect(await (await search(next.access_token)).text()).toContain(
        "Synthetic Platform Engineer",
      );
      expect(executions.value).toBe(2);
      expect(
        logs.filter((l) => l.route === "/oauth/token").map((l) => l.event),
      ).toEqual(["mcp.oauth.token.issued", "mcp.oauth.token.refreshed"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
