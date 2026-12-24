import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { McpWorkerLogEntry } from "../src/types.js";
import { digest } from "../src/oauth-provider.js";
import { origin, proof, app, bindings } from "./oauth-helpers.js";
import {
  withDelegationKeys,
  gatewayWithSearch,
  registerAndAuthorize,
} from "./oauth-gemini-helpers.js";

describe("Gemini-style OAuth discovery and scope recovery (2)", () => {
  it("reproduces the prior read-only Gemini-style grant and returns insufficient_scope for search", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const executeCount = { value: 0 };
    const env = await withDelegationKeys({
      ...bindings,
      GATEWAY: gatewayWithSearch(executeCount),
    });
    const { request, html, tokens } = await registerAndAuthorize(
      env,
      "poros:read offline_access",
      logs,
    );
    expect(html).toContain("Discover Poros tools");
    expect(html).toContain("Maintain connection");
    expect(html).not.toContain("Search job opportunities");
    expect(tokens.scope?.split(" ").sort()).toEqual([
      "offline_access",
      "poros:read",
    ]);

    const discovered = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "gemini-readonly-sim", version: "1" },
        },
      }),
    });
    expect(discovered.status).toBe(200);

    const searched = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "poros_search",
          arguments: {
            query: "Platform Engineer",
            providers: ["mock"],
          },
        },
      }),
    });
    expect(searched.status).toBe(403);
    expect(executeCount.value).toBe(0);
    const challengeHeader = searched.headers.get("www-authenticate") ?? "";
    expect(challengeHeader).toContain("insufficient_scope");
    expect(challengeHeader).toContain('scope="poros:read poros:search"');
    const scopeLog = logs.find(
      (entry) => entry.event === "mcp.oauth.insufficient_scope",
    );
    expect(scopeLog).toMatchObject({
      status: 403,
      errorCode: "AUTHORIZATION_FAILED",
      requiredScope: "poros:read poros:search",
      missingScope: "poros:search",
    });
  });

  it("keeps hybrid legacy bearer and OAuth access-token paths working", async () => {
    const executeCount = { value: 0 };
    const digestValue = await digest(proof);
    const env = await withDelegationKeys({
      ...bindings,
      MCP_AUTH_MODE: "hybrid",
      MCP_LEGACY_TOKEN_DIGESTS: digestValue,
      GATEWAY: gatewayWithSearch(executeCount),
    });
    const legacy = await app.request(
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
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "hybrid-legacy", version: "1" },
          },
        }),
      },
      env,
      createExecutionContext(),
    );
    expect(legacy.status).toBe(200);

    const { request, tokens } = await registerAndAuthorize(
      env,
      "poros:read poros:search",
    );
    const oauth = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "hybrid-oauth", version: "1" },
        },
      }),
    });
    expect(oauth.status).toBe(200);

    const rejectedOrigin = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        origin: "https://evil.example",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "hybrid-oauth", version: "1" },
        },
      }),
    });
    expect(rejectedOrigin.status).toBe(403);
    expect(
      ((await rejectedOrigin.json()) as { error: { code: string } }).error.code,
    ).toBe("ORIGIN_NOT_ALLOWED");
  });

  it("authorizes search without step-up when the client follows discovery scopes", async () => {
    const executeCount = { value: 0 };
    const seenPaths: string[] = [];
    const env = await withDelegationKeys({
      ...bindings,
      GATEWAY: gatewayWithSearch(executeCount, seenPaths),
    });
    const discoveredScope = "poros:read poros:search offline_access";
    const { request, html, tokens } = await registerAndAuthorize(
      env,
      discoveredScope,
    );
    expect(html).toContain("Discover Poros tools");
    expect(html).toContain("Search job opportunities");
    expect(html).toContain("Maintain connection");
    expect(tokens.scope?.split(" ").sort()).toEqual([
      "offline_access",
      "poros:read",
      "poros:search",
    ]);

    const initialized = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "gemini-sim", version: "1" },
        },
      }),
    });
    expect(initialized.status).toBe(200);

    const listed = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    });
    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain("poros_search");

    const searched = await request("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + tokens.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "poros_search",
          arguments: {
            query: "Platform Engineer",
            providers: ["mock"],
          },
        },
      }),
    });
    expect(searched.status).toBe(200);
    expect(searched.headers.get("www-authenticate")).toBeNull();
    const searchBody = await searched.text();
    expect(executeCount.value).toBe(1);
    expect(seenPaths.some((path) => path.includes("/execute"))).toBe(true);
    expect(searchBody).toContain("Synthetic Platform Engineer");
    expect(searchBody).not.toContain(tokens.access_token);
    expect(searchBody).not.toContain(proof);
  });
});
