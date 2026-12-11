import {
  createExecutionContext,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings } from "../src/types.js";
import { coordinator, digest } from "../src/oauth-provider.js";
import { presentedResourceMatches } from "../src/oauth.js";

const origin = "https://poros.example";
const redirect = "https://agent.example/callback";
const resource = origin + "/mcp";
const proof = "synthetic-principal-proof";
const app = createMcpWorkerApp();
const limit = { limit: async () => ({ success: true }) };
const caps = {
  apiVersion: "v1",
  principalId: "test-user",
  providers: [],
  limits: {
    maxRequestBodyBytes: 65536,
    maxResponseBodyBytes: 2097152,
    maxPageSize: 100,
    maxTimeoutMs: 8000,
  },
};
const bindings: McpWorkerBindings = {
  ...env,
  MCP_AUTH_MODE: "oauth",
  MCP_OAUTH_ISSUER: origin,
  MCP_GATEWAY_TRANSPORT: "service-binding",
  RL_MCP_PREAUTH: limit,
  RL_MCP_PRINCIPAL: limit,
  RL_MCP_UNAUTHENTICATED: limit,
  GATEWAY: {
    async fetch(input, init) {
      const req = new Request(input, init);
      if (new URL(req.url).pathname === "/health")
        return Response.json({
          status: "ok",
          apiVersion: "v1",
          contractVersion: "1.2.0",
        });
      const header = req.headers.get("authorization");
      expect(
        header === "Bearer " + proof || header?.startsWith("Poros-Delegation "),
      ).toBe(true);
      return Response.json(caps);
    },
  },
  MCP_DELEGATION_KID: "fixture",
  MCP_DELEGATION_AUDIENCE: "local-gateway",
};
function call(path: string, init?: RequestInit) {
  return app.request(origin + path, init, bindings, createExecutionContext());
}
const post = (
  path: string,
  fields: Record<string, string>,
  headers?: Record<string, string>,
) =>
  call(path, {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: headers ?? {},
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

describe("OAuth connection", () => {
  it("expires an issued code before the storage cleanup alarm", async () => {
    const store = coordinator(bindings);
    const code = "fixture-expiring-code";
    const id = await digest(code);
    await store.registerCode(id);
    await runInDurableObject(store, (_object, state) => {
      state.storage.sql.exec("UPDATE records SET expiry=0 WHERE id=?", id);
    });
    const result = await store.exchange(
      new Request(origin + "/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          client_id: "fixture",
        }),
      }),
    );
    expect(result.status).toBe(400);
    expect(await result.json()).toEqual({ error: "invalid_grant" });
  });

  it("binds consent, code exchange, refresh and revocation to a registered client", async () => {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    bindings.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const metadata = await call("/.well-known/oauth-protected-resource/mcp");
    expect(await metadata.json()).toMatchObject({
      resource,
      authorization_servers: [origin],
    });
    const as = await call("/.well-known/oauth-authorization-server");
    expect(await as.json()).toMatchObject({
      issuer: origin,
      code_challenge_methods_supported: ["S256"],
    });
    const invalidRegistration = (metadata: Record<string, unknown>) =>
      call("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(metadata),
      });
    expect(
      (
        await invalidRegistration({
          redirect_uris: ["http://unsafe.example/callback"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await invalidRegistration({
          redirect_uris: [redirect],
          grant_types: ["password"],
        })
      ).status,
    ).toBe(400);
    const unauth = await call("/mcp", { method: "POST" });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      "/.well-known/oauth-protected-resource/mcp",
    );
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json<{ client_id: string }>()).client_id;
    for (const unauthorized of [client, proof]) {
      const response = await call("/mcp", {
        method: "POST",
        headers: { authorization: "Bearer " + unauthorized },
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(
        "invalid_token",
      );
    }
    const verifier = "x".repeat(48);
    const challenge = btoa(
      String.fromCharCode(
        ...new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(verifier),
          ),
        ),
      ),
    )
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    const query = new URLSearchParams({
      client_id: client,
      redirect_uri: redirect,
      response_type: "code",
      scope: "poros:read poros:search offline_access",
      resource,
      state: "client-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const invalid = new URLSearchParams(query);
    invalid.set("redirect_uri", "https://other.example/callback");
    const redirectError = await call("/authorize?" + invalid);
    expect(redirectError.status).toBe(400);
    expect(redirectError.headers.has("location")).toBe(false);
    const denyPage = await call("/authorize?" + query);
    expect(denyPage.headers.get("referrer-policy")).toBe("same-origin");
    const denyHandle = (await denyPage.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const denied = await post(
      "/authorize",
      { decision: "deny", handle: denyHandle! },
      { origin, cookie: denyPage.headers.get("set-cookie")!.split(";")[0]! },
    );
    expect(denied.status).toBe(303);
    expect(denied.headers.get("referrer-policy")).toBe("no-referrer");
    expect(
      new URL(denied.headers.get("location")!).searchParams.get("error"),
    ).toBe("access_denied");
    const page = await call("/authorize?" + query);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const handle = (await page.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    expect(handle).toBeTruthy();
    const cookie = page.headers.get("set-cookie")!.split(";")[0]!;
    const nullOrigin = await post(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      { origin: "null", cookie },
    );
    expect(nullOrigin.status).toBe(403);
    expect(
      ((await nullOrigin.json()) as { error: { code: string } }).error.code,
    ).toBe("ORIGIN_NOT_ALLOWED");
    const unrelatedOrigin = await post(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      {
        origin: "https://other.example",
        cookie,
      },
    );
    expect(unrelatedOrigin.status).toBe(403);
    expect(
      ((await unrelatedOrigin.json()) as { error: { code: string } }).error
        .code,
    ).toBe("ORIGIN_NOT_ALLOWED");
    const approved = await post(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      { origin, cookie },
    );
    expect(approved.status).toBe(303);
    expect(approved.headers.get("referrer-policy")).toBe("no-referrer");
    const callback = new URL(approved.headers.get("location")!);
    expect(callback.searchParams.get("iss")).toBe(origin);
    expect(callback.searchParams.get("state")).toBe("client-state");
    const exchange = {
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      client_id: client,
      resource,
      redirect_uri: redirect,
      code_verifier: verifier,
    };
    expect(
      (await post("/oauth/token", { ...exchange, code_verifier: "wrong" }))
        .status,
    ).toBe(400);
    expect(
      (
        await post("/oauth/token", {
          ...exchange,
          resource: "https://other.example/mcp",
        })
      ).status,
    ).toBe(400);
    const responses = await Promise.all([
      post("/oauth/token", exchange),
      post("/oauth/token", exchange),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
    const tokens = await responses
      .find((r) => r.ok)!
      .json<{ access_token: string; refresh_token: string }>();
    const use = (token: string) =>
      call("/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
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
      });
    expect((await use(tokens.access_token)).status).toBe(200);
    const wrongHost = await app.request(
      "https://other.example/mcp",
      {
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
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "fixture", version: "1" },
          },
        }),
      },
      bindings,
      createExecutionContext(),
    );
    expect(wrongHost.status).toBe(401);
    const installedGateway = bindings.GATEWAY!;
    try {
      bindings.GATEWAY = {
        fetch: async () =>
          Response.json({
            status: "ok",
            apiVersion: "v1",
            contractVersion: "1.1.0",
          }),
      };
      expect((await use(tokens.access_token)).status).toBe(409);
    } finally {
      bindings.GATEWAY = installedGateway;
    }
    const refresh = {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: client,
      resource,
    };
    const rotated = await post("/oauth/token", {
      ...refresh,
      scope: "poros:read offline_access",
    });
    expect(rotated.status).toBe(200);
    expect((await post("/oauth/token", refresh)).status).toBe(400);
    const next = await rotated.json<{
      refresh_token: string;
      access_token: string;
    }>();
    const limited = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + next.access_token,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "poros_search",
          arguments: { query: "Engineer", profile: "quick" },
        },
      }),
    });
    expect(limited.status).toBe(403);
    expect(limited.headers.get("www-authenticate")).toContain(
      "insufficient_scope",
    );
    expect(
      (
        await post("/oauth/token", {
          client_id: client,
          token: next.refresh_token,
        })
      ).status,
    ).toBe(200);
    expect((await use(tokens.access_token)).status).toBe(401);
    expect((await use(next.access_token)).status).toBe(401);
  });
});
