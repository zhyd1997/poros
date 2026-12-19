import {
  createExecutionContext,
  env,
  runInDurableObject,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";
import { coordinator, digest } from "../src/oauth-provider.js";
import {
  presentedResourceMatches,
  redirectMatchesRegistration,
  serializeInlineScript,
} from "../src/oauth.js";
import { OAUTH_UI_CSS, oauthUiStyleHash } from "../src/ui/styles.js";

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
      if (
        header !== "Bearer " + proof &&
        !header?.startsWith("Poros-Delegation ")
      )
        return Response.json({ error: "unauthorized" }, { status: 401 });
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
function completionUrl(body: string) {
  const href = body.match(/<a[^>]*\shref="([^"]*)"/)?.[1];
  if (!href) throw new Error("missing continue link");
  return new URL(
    href
      .replaceAll("&amp;", "&")
      .replaceAll("&quot;", '"')
      .replaceAll("&#39;", "'")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">"),
  );
}

async function expectCompletion(response: Response, body: string) {
  expect(response.status).toBe(200);
  expect(response.headers.get("location")).toBeNull();
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toContain("text/html");
  const csp = response.headers.get("content-security-policy") ?? "";
  const nonce = csp.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)?.[1];
  const styleHash = await oauthUiStyleHash();
  expect(nonce).toBeTruthy();
  expect(csp).toContain(`style-src '${styleHash}'`);
  expect(csp).toContain("form-action 'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain(redirect);
  expect(body).toContain(`nonce="${nonce}"`);
  expect(body.match(/<script/g)).toHaveLength(1);
  expect(body).not.toContain(proof);
  expect(body).toMatch(/Authorization approved|Authorization cancelled/);
  return completionUrl(body);
}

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
      scopes_supported: ["poros:read", "poros:search"],
      bearer_methods_supported: ["header"],
    });
    const as = await call("/.well-known/oauth-authorization-server");
    expect(await as.json()).toMatchObject({
      issuer: origin,
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["poros:read", "poros:search", "offline_access"],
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
    const unauthChallenge = unauth.headers.get("www-authenticate") ?? "";
    expect(unauthChallenge).toContain(
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(unauthChallenge).toContain(
      'scope="poros:read poros:search offline_access"',
    );
    expect(unauthChallenge).not.toContain("error=");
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
    const plain = new URLSearchParams(query);
    plain.set("code_challenge_method", "plain");
    const plainPage = await call("/authorize?" + plain);
    expect(plainPage.status).toBe(303);
    expect(plainPage.headers.get("cache-control")).toBe("no-store");
    expect(
      new URL(plainPage.headers.get("location")!).searchParams.get("error"),
    ).toBe("invalid_request");
    const denyPage = await call("/authorize?" + query);
    expect(denyPage.headers.get("referrer-policy")).toBe("same-origin");
    const styleHash = await oauthUiStyleHash();
    expect(denyPage.headers.get("content-security-policy")).toBe(
      `default-src 'none'; style-src '${styleHash}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
    );
    const denyHtml = await denyPage.text();
    expect(denyHtml).not.toContain(redirect);
    expect(denyHtml).toContain("Poros Access Token");
    expect(denyHtml).toContain("Connect to Poros");
    expect(denyHtml).toContain("Discover Poros tools");
    expect(denyHtml).toContain("Search job opportunities");
    expect(denyHtml).toContain("Maintain connection");
    expect(denyHtml).toContain("poros:read");
    expect(denyHtml).toContain("poros:search");
    expect(denyHtml).toContain("offline_access");
    expect(denyHtml).toContain("are not verified identities");
    expect(denyHtml).toContain('value="approve"');
    expect(denyHtml).toContain('value="deny"');
    expect(denyHtml).toContain("formnovalidate");
    expect(denyHtml).toContain('rel="noreferrer noopener"');
    expect(denyHtml).toContain('referrerpolicy="no-referrer"');
    const styleContent = denyHtml.match(/<style>([\s\S]*?)<\/style>/)?.[1];
    expect(styleContent).toBe(OAUTH_UI_CSS);
    expect(styleHash.startsWith("sha256-")).toBe(true);
    const denyHandle = denyHtml.match(/name="handle"\s+value="([^"]+)"/)?.[1];
    const denied = await post(
      "/authorize",
      { decision: "deny", handle: denyHandle! },
      { origin, cookie: denyPage.headers.get("set-cookie")!.split(";")[0]! },
    );
    const deniedHtml = await denied.text();
    const deniedCallback = await expectCompletion(denied, deniedHtml);
    expect(deniedHtml).toContain("Authorization cancelled");
    expect(deniedCallback.searchParams.get("error")).toBe("access_denied");
    expect(deniedCallback.searchParams.get("state")).toBe("client-state");
    expect(deniedCallback.origin + deniedCallback.pathname).toBe(redirect);
    const hostileQuery = new URLSearchParams(query);
    hostileQuery.set("state", "</script><script>alert(1)</script>&");
    const hostilePage = await call("/authorize?" + hostileQuery);
    const hostileHandle = (await hostilePage.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const hostileDenied = await post(
      "/authorize",
      { decision: "deny", handle: hostileHandle! },
      {
        origin,
        cookie: hostilePage.headers.get("set-cookie")!.split(";")[0]!,
      },
    );
    const hostileHtml = await hostileDenied.text();
    const hostileCallback = await expectCompletion(hostileDenied, hostileHtml);
    expect(hostileCallback.searchParams.get("state")).toBe(
      "</script><script>alert(1)</script>&",
    );
    expect(hostileHtml).not.toContain("</script><script>");
    const badPage = await call("/authorize?" + query);
    const badHandle = (await badPage.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const badCredential = "not-the-proof";
    const rejectedCredential = await post(
      "/authorize",
      {
        handle: badHandle!,
        decision: "approve",
        credential: badCredential,
      },
      { origin, cookie: badPage.headers.get("set-cookie")!.split(";")[0]! },
    );
    expect(rejectedCredential.status).toBe(401);
    const rejectedBody = await rejectedCredential.text();
    expect(rejectedBody).not.toContain(badCredential);
    expect(rejectedCredential.headers.get("location")).toBeNull();
    expect(JSON.parse(rejectedBody)).toEqual({ error: "access_denied" });
    const htmlFailPage = await call("/authorize?" + query);
    const htmlFailHandle = (await htmlFailPage.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const rejectedHtmlResponse = await post(
      "/authorize",
      {
        handle: htmlFailHandle!,
        decision: "approve",
        credential: badCredential,
      },
      {
        origin,
        cookie: htmlFailPage.headers.get("set-cookie")!.split(";")[0]!,
        accept: "text/html",
      },
    );
    expect(rejectedHtmlResponse.status).toBe(401);
    expect(rejectedHtmlResponse.headers.get("content-type")).toContain(
      "text/html",
    );
    const rejectedHtmlBody = await rejectedHtmlResponse.text();
    expect(rejectedHtmlBody).toContain("Access token rejected");
    expect(rejectedHtmlBody).toContain("restart the connection");
    expect(rejectedHtmlBody).not.toContain(badCredential);
    expect(rejectedHtmlBody).not.toContain("stack");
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
    const approvedHtml = await approved.text();
    const callback = await expectCompletion(approved, approvedHtml);
    expect(approvedHtml).toContain("Authorization approved");
    expect(approvedHtml).not.toContain(proof);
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
    const limitedChallenge = limited.headers.get("www-authenticate") ?? "";
    expect(limitedChallenge).toContain("insufficient_scope");
    expect(limitedChallenge).toContain('scope="poros:read poros:search"');
    expect(limitedChallenge).not.toContain("offline_access");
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

  it("revokes the entire token family when a rotated refresh token is replayed and enforces RFC 6749 Basic auth", async () => {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    bindings.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential Reuse Fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "client_secret_basic",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId, client_secret: clientSecret } =
      await reg.json<{ client_id: string; client_secret: string }>();
    const basicHeader =
      "Basic " +
      btoa(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      );

    // Malformed Basic header returns 401 with WWW-Authenticate: Basic.
    const badBasic = await post(
      "/oauth/token",
      { grant_type: "authorization_code", code: "abc" },
      { authorization: "Basic not-a-colon-pair" },
    );
    expect(badBasic.status).toBe(401);
    expect(badBasic.headers.get("www-authenticate")).toBe("Basic");

    // Multiple authentication methods (Basic + body client_id) returns 400 invalid_request.
    const multiAuth = await post(
      "/oauth/token",
      { grant_type: "authorization_code", code: "abc", client_id: clientId },
      { authorization: basicHeader },
    );
    expect(multiAuth.status).toBe(400);
    expect(await multiAuth.json()).toEqual({ error: "invalid_request" });

    // Complete authorization and exchange using Basic auth.
    const verifier = "z".repeat(48);
    const codeChallenge = btoa(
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
    const page = await call(
      "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read offline_access",
          resource,
          state: "reuse-test",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }),
    );
    const handle = (await page.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const approved = await post(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      { origin, cookie: page.headers.get("set-cookie")!.split(";")[0]! },
    );
    const callback = await expectCompletion(approved, await approved.text());
    const initial = await (
      await post(
        "/oauth/token",
        {
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          resource,
          redirect_uri: redirect,
          code_verifier: verifier,
        },
        { authorization: basicHeader },
      )
    ).json<{ access_token: string; refresh_token: string }>();

    // First rotation succeeds.
    const rotatedRes = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: initial.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(rotatedRes.status).toBe(200);
    const rotated = await rotatedRes.json<{
      access_token: string;
      refresh_token: string;
    }>();

    // Replaying the rotated (previous) refresh token fails AND revokes the entire family.
    const replayed = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: initial.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toEqual({ error: "invalid_grant" });

    // Both the newly rotated access token and refresh token are now invalidated.
    const afterReplayMcp = await call("/mcp", {
      method: "POST",
      headers: {
        authorization: "Bearer " + rotated.access_token,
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
    expect(afterReplayMcp.status).toBe(401);
    const afterReplayRefresh = await post(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: rotated.refresh_token,
        resource,
      },
      { authorization: basicHeader },
    );
    expect(afterReplayRefresh.status).toBe(400);
    expect(await afterReplayRefresh.json()).toEqual({ error: "invalid_grant" });
  });

  it("gates DCR quota after metadata validation, rejects control chars, and enforces per-caller cap", async () => {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    bindings.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const registerFromIp = (ip: string, body: unknown) =>
      call("/oauth/register", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": ip,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });

    // Reject control characters in redirect_uris (WHATWG URL strips \t/\r/\n otherwise).
    const ctrlRes = await registerFromIp("203.0.113.10", {
      redirect_uris: ["https://agent.example/callback\n"],
      token_endpoint_auth_method: "none",
    });
    expect(ctrlRes.status).toBe(400);

    // Repeated invalid payloads must not consume the caller's or global DCR quota.
    for (let i = 0; i < 25; i++) {
      const bad = await registerFromIp("203.0.113.10", {
        redirect_uris: ["http://insecure.example/cb"],
      });
      expect(bad.status).toBe(400);
    }

    // Valid registrations from one IP hit the per-caller cap (20/day) without exhausting global quota.
    for (let i = 0; i < 20; i++) {
      const ok = await registerFromIp("203.0.113.10", {
        client_name: `Caller-${i}`,
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      });
      expect(ok.status, `registration ${i}`).toBe(201);
    }
    const capped = await registerFromIp("203.0.113.10", {
      client_name: "Caller-Overflow",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(capped.status).toBe(429);
    expect(await capped.json()).toEqual({ error: "temporarily_unavailable" });

    // A different IP is still admitted.
    const otherIp = await registerFromIp("203.0.113.11", {
      client_name: "Other-Caller",
      redirect_uris: [redirect],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(otherIp.status).toBe(201);

    // Per-IP cap respects MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT override when configured.
    const customCapEnv: McpWorkerBindings = {
      ...bindings,
      MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT: "2",
    };
    for (let i = 0; i < 2; i++) {
      const ok = await app.request(
        origin + "/oauth/register",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "203.0.113.99",
          },
          body: JSON.stringify({
            client_name: `CustomCap-${i}`,
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
          }),
        },
        customCapEnv,
        createExecutionContext(),
      );
      expect(ok.status).toBe(201);
    }
    const customCapped = await app.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.99",
        },
        body: JSON.stringify({
          client_name: "CustomCap-Overflow",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
        }),
      },
      customCapEnv,
      createExecutionContext(),
    );
    expect(customCapped.status).toBe(429);

    // Callers without cf-connecting-ip (unknown-caller) are bounded by global cap, not artificially collapsed to per-IP cap.
    for (let i = 0; i < 3; i++) {
      const noIp = await app.request(
        origin + "/oauth/register",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: `NoIp-${i}`,
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
          }),
        },
        customCapEnv,
        createExecutionContext(),
      );
      expect(noIp.status).toBe(201);
    }
  });

  it("enforces HTTP edge cases, callback length guard, Retry-After rate-limit HTML, consent cookie cleanup, and OAuth audit logs", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    const envWithKey: McpWorkerBindings = {
      ...bindings,
      MCP_DELEGATION_PRIVATE_JWK: JSON.stringify(
        await crypto.subtle.exportKey("jwk", keys.privateKey),
      ),
    };

    // 1. 405 on protected-resource metadata includes Allow: GET.
    const methodNotAllowed = await loggedApp.request(
      origin + "/.well-known/oauth-protected-resource/mcp",
      { method: "POST" },
      envWithKey,
      createExecutionContext(),
    );
    expect(methodNotAllowed.status).toBe(405);
    expect(methodNotAllowed.headers.get("allow")).toBe("GET");

    // 2. OAuth DCR error emits structured audit log with bounded route label.
    const badDcr = await loggedApp.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["http://bad.example/cb"] }),
      },
      envWithKey,
      createExecutionContext(),
    );
    expect(badDcr.status).toBe(400);
    expect(
      logs.some(
        (entry) =>
          entry.event === "mcp.oauth.error" &&
          entry.route === "/oauth/register" &&
          entry.status === 400,
      ),
    ).toBe(true);

    // 3. Content-Type validation on /oauth/token is case-insensitive and rejects suffix-spoofed types.
    const spoofedCt = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded-bogus",
        },
        body: "grant_type=authorization_code&code=x&client_id=c",
      },
      envWithKey,
      createExecutionContext(),
    );
    expect(spoofedCt.status).toBe(400);
    expect(await spoofedCt.json()).toEqual({ error: "invalid_request" });

    const mixedCaseCt = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        headers: {
          "content-type": "Application/X-WWW-Form-UrlEncoded; charset=UTF-8",
        },
        body: "grant_type=authorization_code&code=missing&client_id=c",
      },
      envWithKey,
      createExecutionContext(),
    );
    // Passes Content-Type check and reaches OAuthState grant check (invalid_grant).
    expect(mixedCaseCt.status).toBe(400);
    expect(await mixedCaseCt.json()).toEqual({ error: "invalid_grant" });

    // 4. Rate-limited GET /authorize renders rate_limited HTML with Retry-After and logs mcp.oauth.rate_limited.
    const rateLimitedEnv: McpWorkerBindings = {
      ...envWithKey,
      RL_MCP_UNAUTHENTICATED: { limit: async () => ({ success: false }) },
    };
    const rateLimitedHtml = await loggedApp.request(
      origin + "/authorize",
      { method: "GET", headers: { accept: "text/html" } },
      rateLimitedEnv,
      createExecutionContext(),
    );
    expect(rateLimitedHtml.status).toBe(429);
    expect(rateLimitedHtml.headers.get("retry-after")).toBe("60");
    expect(await rateLimitedHtml.text()).toContain(
      "Authorization rate limited",
    );
    expect(
      logs.some(
        (entry) =>
          entry.event === "mcp.oauth.rate_limited" &&
          entry.route === "/authorize" &&
          entry.status === 429,
      ),
    ).toBe(true);

    // 5. Oversized state on GET /authorize is rejected before creating a consent session.
    const reg = await loggedApp.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.12",
        },
        body: JSON.stringify({
          client_name: "Edge Case Fixture",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
        }),
      },
      envWithKey,
      createExecutionContext(),
    );
    expect(reg.status).toBe(201);
    const { client_id: clientId } = await reg.json<{ client_id: string }>();
    const verifier = "v".repeat(48);
    const codeChallenge = btoa(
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
    const hugeState = await loggedApp.request(
      origin +
        "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read",
          resource,
          state: "s".repeat(3600),
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }),
      { headers: { accept: "text/html" } },
      envWithKey,
      createExecutionContext(),
    );
    expect(hugeState.status).toBe(400);
    expect(hugeState.headers.get("set-cookie")).toBeNull();

    // 6. Failed consent POST forwards Set-Cookie clearing the consumed consent cookie.
    const consentPage = await loggedApp.request(
      origin +
        "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read",
          resource,
          state: "ok-state",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }),
      undefined,
      envWithKey,
      createExecutionContext(),
    );
    const handle = (await consentPage.text()).match(
      /name="handle"\s+value="([^"]+)"/,
    )?.[1];
    const failedApprove = await loggedApp.request(
      origin + "/authorize",
      {
        method: "POST",
        headers: {
          origin,
          cookie: consentPage.headers.get("set-cookie")!.split(";")[0]!,
          accept: "text/html",
        },
        body: new URLSearchParams({
          handle: handle!,
          decision: "approve",
          credential: "wrong-access-token",
        }),
      },
      envWithKey,
      createExecutionContext(),
    );
    expect(failedApprove.status).toBe(401);
    expect(failedApprove.headers.get("set-cookie")).toContain("Max-Age=0");

    // 7. URLSearchParams-expanded characters (! ' ( ) *) in state are caught at GET /authorize.
    const bangState = await loggedApp.request(
      origin +
        "/authorize?" +
        new URLSearchParams({
          client_id: clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read",
          resource,
          state: "!".repeat(1500),
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
        }),
      { headers: { accept: "text/html" } },
      envWithKey,
      createExecutionContext(),
    );
    expect(bangState.status).toBe(400);
    expect(bangState.headers.get("set-cookie")).toBeNull();
    expect(bangState.headers.get("x-request-id")).toBeTruthy();
    expect(bangState.headers.get("x-content-type-options")).toBe("nosniff");

    // 8. OAuth 429 and 503 JSON responses preserve X-Request-Id and X-Content-Type-Options: nosniff.
    const rateLimitedJson = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=x&client_id=c",
      },
      rateLimitedEnv,
      createExecutionContext(),
    );
    expect(rateLimitedJson.status).toBe(429);
    expect(rateLimitedJson.headers.get("retry-after")).toBe("60");
    expect(rateLimitedJson.headers.get("x-request-id")).toBeTruthy();
    expect(rateLimitedJson.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );

    const unavailableLimiterEnv: McpWorkerBindings = {
      ...envWithKey,
      RL_MCP_UNAUTHENTICATED: {
        limit: async () => {
          throw new Error("limiter down");
        },
      },
    };
    const limiterDownJson = await loggedApp.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: [redirect] }),
      },
      unavailableLimiterEnv,
      createExecutionContext(),
    );
    expect(limiterDownJson.status).toBe(503);
    expect(limiterDownJson.headers.get("x-request-id")).toBeTruthy();
    expect(limiterDownJson.headers.get("x-content-type-options")).toBe(
      "nosniff",
    );
  });

  it("retains full refresh history, authenticates confidential clients before revoking, and tolerates in-flight concurrent refresh races", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    const envWithKey: McpWorkerBindings = {
      ...bindings,
      MCP_DELEGATION_PRIVATE_JWK: JSON.stringify(
        await crypto.subtle.exportKey("jwk", keys.privateKey),
      ),
    };
    const req = (path: string, init?: RequestInit) =>
      loggedApp.request(
        origin + path,
        init,
        envWithKey,
        createExecutionContext(),
      );
    const formPost = (
      path: string,
      fields: Record<string, string>,
      headers?: Record<string, string>,
    ) =>
      req(path, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: headers ?? {},
      });
    const mcpCall = (accessToken: string) =>
      req("/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer " + accessToken,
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

    async function authorizeClient(authMethod: "client_secret_basic" | "none") {
      const reg = await req("/oauth/register", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.20",
        },
        body: JSON.stringify({
          client_name: `Fixture-${authMethod}`,
          redirect_uris: [redirect],
          token_endpoint_auth_method: authMethod,
          grant_types: ["authorization_code", "refresh_token"],
        }),
      });
      expect(reg.status).toBe(201);
      const client = await reg.json<{
        client_id: string;
        client_secret?: string;
      }>();
      const verifier = "k".repeat(48);
      const codeChallenge = btoa(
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
      const page = await req(
        "/authorize?" +
          new URLSearchParams({
            client_id: client.client_id,
            redirect_uri: redirect,
            response_type: "code",
            scope: "poros:read offline_access",
            resource,
            state: "replay-check",
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
      );
      const handle = (await page.text()).match(
        /name="handle"\s+value="([^"]+)"/,
      )?.[1];
      const approved = await formPost(
        "/authorize",
        { handle: handle!, decision: "approve", credential: proof },
        { origin, cookie: page.headers.get("set-cookie")!.split(";")[0]! },
      );
      const callback = await expectCompletion(approved, await approved.text());
      const basic = client.client_secret
        ? "Basic " +
          btoa(
            `${encodeURIComponent(client.client_id)}:${encodeURIComponent(client.client_secret)}`,
          )
        : undefined;
      const code = callback.searchParams.get("code")!;
      // Concurrent authorization code exchange: at most one succeeds.
      const exchangeFields = {
        grant_type: "authorization_code",
        code,
        resource,
        redirect_uri: redirect,
        code_verifier: verifier,
        ...(basic ? {} : { client_id: client.client_id }),
      };
      const exchangeHeaders = basic ? { authorization: basic } : undefined;
      const [ex1, ex2] = await Promise.all([
        formPost("/oauth/token", exchangeFields, exchangeHeaders),
        formPost("/oauth/token", exchangeFields, exchangeHeaders),
      ]);
      const statuses = [ex1.status, ex2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 400]);
      const winner = ex1.status === 200 ? ex1 : ex2;
      const tokens = await winner.json<{
        access_token: string;
        refresh_token: string;
      }>();
      return { client, basic, tokens };
    }

    // --- 1. Confidential client: RT0 -> RT1 -> RT2, auth ordering, and multi-generation replay ---
    const conf = await authorizeClient("client_secret_basic");
    const otherPublic = await authorizeClient("none");
    const rt0 = conf.tokens.refresh_token;

    // RT0 -> RT1
    const r1Res = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: conf.basic! },
    );
    expect(r1Res.status).toBe(200);
    const t1 = await r1Res.json<{
      access_token: string;
      refresh_token: string;
    }>();

    // Unauthenticated replay attempts against RT0 (previous) MUST return 401/400 WITHOUT revoking RT1/AT1.
    const wrongSecret =
      "Basic " +
      btoa(`${encodeURIComponent(conf.client.client_id)}:wrong-secret`);
    const replayWrongSecret = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: wrongSecret },
    );
    expect(replayWrongSecret.status).toBe(401);
    expect(await replayWrongSecret.json()).toEqual({ error: "invalid_client" });
    expect((await mcpCall(t1.access_token)).status).toBe(200);

    const replayMissingSecret = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rt0,
      client_id: conf.client.client_id,
      resource,
    });
    expect(replayMissingSecret.status).toBe(401);
    expect(await replayMissingSecret.json()).toEqual({
      error: "invalid_client",
    });
    expect((await mcpCall(t1.access_token)).status).toBe(200);

    const replayWrongClient = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: rt0,
      client_id: otherPublic.client.client_id,
      resource,
    });
    expect(replayWrongClient.status).toBe(400);
    expect(await replayWrongClient.json()).toEqual({ error: "invalid_grant" });
    expect((await mcpCall(t1.access_token)).status).toBe(200);

    // RT1 -> RT2 (RT0 transitions from 'previous' to 'used' instead of being deleted).
    const r2Res = await formPost(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: t1.refresh_token,
        resource,
      },
      { authorization: conf.basic! },
    );
    expect(r2Res.status).toBe(200);
    const t2 = await r2Res.json<{
      access_token: string;
      refresh_token: string;
    }>();
    expect((await mcpCall(t2.access_token)).status).toBe(200);

    // Unauthenticated replay against RT0 (used) STILL returns 401 without revoking RT2/AT2.
    const usedWrongSecret = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: wrongSecret },
    );
    expect(usedWrongSecret.status).toBe(401);
    expect((await mcpCall(t2.access_token)).status).toBe(200);

    // Authenticated owning-client replay of RT0 (used, 2 generations old) revokes BOTH SQLite and OAUTH_KV!
    const replayRt0 = await formPost(
      "/oauth/token",
      { grant_type: "refresh_token", refresh_token: rt0, resource },
      { authorization: conf.basic! },
    );
    expect(replayRt0.status).toBe(400);
    expect(await replayRt0.json()).toEqual({ error: "invalid_grant" });
    expect((await mcpCall(t2.access_token)).status).toBe(401);
    const rt2AfterReplay = await formPost(
      "/oauth/token",
      {
        grant_type: "refresh_token",
        refresh_token: t2.refresh_token,
        resource,
      },
      { authorization: conf.basic! },
    );
    expect(rt2AfterReplay.status).toBe(400);
    // Verify OAUTH_KV grant & access token were also revoked (not merely SQLite).
    const [uId, gId] = t2.refresh_token.split(":");
    expect(await envWithKey.OAUTH_KV!.get(`grant:${uId}:${gId}`)).toBeNull();

    // --- 2. Concurrent in-flight same-RT refresh does NOT revoke winner's AT1/RT1 ---
    const concurrentClient = await authorizeClient("none");
    const cRt0 = concurrentClient.tokens.refresh_token;
    const [cr1, cr2] = await Promise.all([
      formPost("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: cRt0,
        client_id: concurrentClient.client.client_id,
        resource,
      }),
      formPost("/oauth/token", {
        grant_type: "refresh_token",
        refresh_token: cRt0,
        client_id: concurrentClient.client.client_id,
        resource,
      }),
    ]);
    expect([cr1.status, cr2.status].sort((a, b) => a - b)).toEqual([200, 400]);
    const cWinner = cr1.status === 200 ? cr1 : cr2;
    const cNext = await cWinner.json<{
      access_token: string;
      refresh_token: string;
    }>();
    // Winner's AT1 and RT1 remain valid after in-flight collision.
    expect((await mcpCall(cNext.access_token)).status).toBe(200);
    const cR2 = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: cNext.refresh_token,
      client_id: concurrentClient.client.client_id,
      resource,
    });
    expect(cR2.status).toBe(200);
    const cNext2 = await cR2.json<{
      access_token: string;
      refresh_token: string;
    }>();

    // Post-rotation replay of cRt0 AFTER rotation still revokes the entire family.
    const postRotationReplay = await formPost("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: cRt0,
      client_id: concurrentClient.client.client_id,
      resource,
    });
    expect(postRotationReplay.status).toBe(400);
    expect((await mcpCall(cNext2.access_token)).status).toBe(401);

    // --- 3. Verify complete /oauth/token structured logs & zero secret leakage ---
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.token.issued" &&
          l.oauthGrantType === "authorization_code",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.token.refreshed" &&
          l.oauthGrantType === "refresh_token",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.refresh_replay_revoked" &&
          l.oauthReason === "refresh_token_replayed",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.refresh_concurrent_conflict" &&
          l.oauthReason === "refresh_token_concurrent_conflict",
      ),
    ).toBe(true);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.error" &&
          l.status === 401 &&
          l.oauthCategory === "client-authentication",
      ),
    ).toBe(true);
    expect(logs.every((l) => Boolean(l.requestId))).toBe(true);
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(conf.client.client_secret!);
    expect(serializedLogs).not.toContain(rt0);
    expect(serializedLogs).not.toContain(t2.access_token);
    expect(serializedLogs).not.toContain(proof);
  });

  it("serializes same-family DO mutations without blocking unrelated reads/refreshes and separates OAuth storage 503 vs delegation 401 logs", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    const envWithKey: McpWorkerBindings = {
      ...bindings,
      MCP_DELEGATION_PRIVATE_JWK: JSON.stringify(
        await crypto.subtle.exportKey("jwk", keys.privateKey),
      ),
    };

    // Setup two independent public clients / token families.
    const setupFamily = async (name: string) => {
      const reg = await loggedApp.request(
        origin + "/oauth/register",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": "198.51.100.30",
          },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: [redirect],
            token_endpoint_auth_method: "none",
            grant_types: ["authorization_code", "refresh_token"],
          }),
        },
        envWithKey,
        createExecutionContext(),
      );
      const { client_id: clientId } = await reg.json<{ client_id: string }>();
      const verifier = "b".repeat(48);
      const codeChallenge = btoa(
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
      const page = await loggedApp.request(
        origin +
          "/authorize?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            response_type: "code",
            scope: "poros:read offline_access",
            resource,
            state: name,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
        undefined,
        envWithKey,
        createExecutionContext(),
      );
      const handle = (await page.text()).match(
        /name="handle"\s+value="([^"]+)"/,
      )?.[1];
      const approved = await loggedApp.request(
        origin + "/authorize",
        {
          method: "POST",
          headers: {
            origin,
            cookie: page.headers.get("set-cookie")!.split(";")[0]!,
          },
          body: new URLSearchParams({
            handle: handle!,
            decision: "approve",
            credential: proof,
          }),
        },
        envWithKey,
        createExecutionContext(),
      );
      const callback = await expectCompletion(approved, await approved.text());
      const tokRes = await loggedApp.request(
        origin + "/oauth/token",
        {
          method: "POST",
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: callback.searchParams.get("code")!,
            client_id: clientId,
            resource,
            redirect_uri: redirect,
            code_verifier: verifier,
          }),
        },
        envWithKey,
        createExecutionContext(),
      );
      expect(tokRes.status).toBe(200);
      const tokens = await tokRes.json<{
        access_token: string;
        refresh_token: string;
      }>();
      return { clientId, tokens };
    };

    const famA = await setupFamily("Barrier-A");
    const famB = await setupFamily("Barrier-B");

    // Advance famA once so famA has RT0 (previous) and RT1 (refresh).
    const a1Res = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: famA.tokens.refresh_token,
          client_id: famA.clientId,
          resource,
        }),
      },
      envWithKey,
      createExecutionContext(),
    );
    expect(a1Res.status).toBe(200);
    const a1 = await a1Res.json<{
      access_token: string;
      refresh_token: string;
    }>();
    const famBAtDigest = await digest(famB.tokens.access_token);

    // Deterministic barrier inside OAuthState DO: pause famA's RT1 -> RT2 mid-KV put,
    // verify unrelated active() + famB refresh complete immediately, queued Replay(RT0) revokes AT2,
    // and KV failure releases the lock cleanly.
    const store = coordinator(envWithKey);
    const barrierResult = await runInDurableObject(store, async (instance) => {
      const doEnv = (instance as unknown as { env: McpWorkerBindings }).env;
      const realKv = doEnv.OAUTH_KV!;
      const [famAUserId, famAGrantId] = a1.refresh_token.split(":");
      const famAGrantKey = `grant:${famAUserId}:${famAGrantId}`;
      let pauseFirstGrantPut = true;
      let throwNextGrantPut = false;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        entered = r;
      });
      let release!: () => void;
      const releasePromise = new Promise<void>((r) => {
        release = r;
      });
      doEnv.OAUTH_KV = new Proxy(realKv, {
        get(target, prop, receiver) {
          if (prop === "put") {
            return async (
              key: string,
              value: string,
              opts?: KVNamespacePutOptions,
            ) => {
              if (throwNextGrantPut && key.startsWith("grant:")) {
                throwNextGrantPut = false;
                throw new Error("synthetic KV write failure");
              }
              if (pauseFirstGrantPut && key === famAGrantKey) {
                pauseFirstGrantPut = false;
                entered();
                await releasePromise;
              }
              return target.put(key, value, opts);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });

      try {
        const refreshA = instance.exchange(
          new Request(origin + "/oauth/token", {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: a1.refresh_token,
              client_id: famA.clientId,
              resource,
            }),
          }),
        );
        await enteredPromise;

        // While famA holds its family lock across KV I/O:
        // 1. Unrelated read-only active() succeeds immediately.
        const bActiveDuringLock = instance.active(famBAtDigest);
        // 2. Unrelated famB refresh succeeds immediately without blocking on famA.
        const refreshB = await instance.exchange(
          new Request(origin + "/oauth/token", {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: famB.tokens.refresh_token,
              client_id: famB.clientId,
              resource,
            }),
          }),
        );
        // 3. Queue Replay(RT0) on famA behind the in-flight RT1 -> RT2 refresh.
        const replayA = instance.exchange(
          new Request(origin + "/oauth/token", {
            method: "POST",
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: famA.tokens.refresh_token,
              client_id: famA.clientId,
              resource,
            }),
          }),
        );

        release();
        const [resA, resReplayA] = await Promise.all([refreshA, replayA]);
        const a2 = await resA.json<{
          access_token: string;
          refresh_token: string;
        }>();
        const a2ActiveAfterQueuedReplay = instance.active(
          await digest(a2.access_token),
        );

        // 4. Fault injection: KV throw releases lock map cleanly.
        const bNext = await refreshB.json<{ refresh_token: string }>();
        throwNextGrantPut = true;
        let kvFailed = false;
        try {
          await instance.exchange(
            new Request(origin + "/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: bNext.refresh_token,
                client_id: famB.clientId,
                resource,
              }),
            }),
          );
        } catch {
          kvFailed = true;
        }
        const locksSizeAfterThrow = (
          instance as unknown as { locks: Map<string, Promise<void>> }
        ).locks.size;

        return {
          bActiveDuringLock,
          refreshBStatus: refreshB.status,
          resAStatus: resA.status,
          resReplayAStatus: resReplayA.status,
          a2ActiveAfterQueuedReplay,
          kvFailed,
          locksSizeAfterThrow,
        };
      } finally {
        doEnv.OAUTH_KV = realKv;
      }
    });

    expect(barrierResult).toEqual({
      bActiveDuringLock: true,
      refreshBStatus: 200,
      resAStatus: 200,
      resReplayAStatus: 400,
      a2ActiveAfterQueuedReplay: false,
      kvFailed: true,
      locksSizeAfterThrow: 0,
    });

    // Separate OAuth storage 503 vs Gateway delegation 401 attribution on /mcp.
    const brokenOAuthStateEnv: McpWorkerBindings = {
      ...envWithKey,
      OAUTH_STATE: {
        getByName: () => ({
          active: async () => {
            throw new Error("DO unavailable");
          },
          exchangeWithTelemetry: async () => {
            throw new Error("DO unavailable");
          },
        }),
      } as unknown as McpWorkerBindings["OAUTH_STATE"],
    };
    const storage503 = await loggedApp.request(
      origin + "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + famB.tokens.access_token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      },
      brokenOAuthStateEnv,
      createExecutionContext(),
    );
    expect(storage503.status).toBe(503);
    expect(
      ((await storage503.json()) as { error: { code: string } }).error.code,
    ).toBe("SERVICE_UNAVAILABLE");
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.storage_unavailable" &&
          l.failureKind === "oauth_storage_unavailable",
      ),
    ).toBe(true);

    const tokenEndpoint503 = await loggedApp.request(
      origin + "/oauth/token",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=refresh_token&refresh_token=x&client_id=c",
      },
      brokenOAuthStateEnv,
      createExecutionContext(),
    );
    expect(tokenEndpoint503.status).toBe(503);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.unavailable" &&
          l.route === "/oauth/token" &&
          l.status === 503,
      ),
    ).toBe(true);

    // Gateway delegation 401 logs mcp.oauth.delegation_rejected (distinct from OAuth AT 401).
    const rejectingGatewayEnv: McpWorkerBindings = {
      ...envWithKey,
      GATEWAY: {
        async fetch(input, init) {
          const req = new Request(input, init);
          if (new URL(req.url).pathname === "/health") {
            return Response.json({
              status: "ok",
              apiVersion: "v1",
              contractVersion: "1.2.0",
            });
          }
          return Response.json(
            { error: { code: "AUTHENTICATION_FAILED", message: "bad sig" } },
            { status: 401 },
          );
        },
      },
    };
    const delegation401 = await loggedApp.request(
      origin + "/mcp",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + famB.tokens.access_token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      },
      rejectingGatewayEnv,
      createExecutionContext(),
    );
    expect(delegation401.status).toBe(401);
    expect(
      logs.some(
        (l) =>
          l.event === "mcp.oauth.delegation_rejected" &&
          l.oauthCategory === "gateway-delegation",
      ),
    ).toBe(true);
  });
});

describe("consent auth failure classification", () => {
  async function beginConsent(env: McpWorkerBindings) {
    const reg = await app.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Classifier Fixture",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
        }),
      },
      env,
      createExecutionContext(),
    );
    expect(reg.status).toBe(201);
    const client = (await reg.json<{ client_id: string }>()).client_id;
    const verifier = "y".repeat(48);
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
    const page = await app.request(
      origin +
        "/authorize?" +
        new URLSearchParams({
          client_id: client,
          redirect_uri: redirect,
          response_type: "code",
          scope: "poros:read",
          resource,
          state: "classify",
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
      undefined,
      env,
      createExecutionContext(),
    );
    const html = await page.text();
    const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
    expect(handle).toBeTruthy();
    return {
      handle: handle!,
      cookie: page.headers.get("set-cookie")!.split(";")[0]!,
    };
  }

  async function approveWithGateway(
    gateway: NonNullable<McpWorkerBindings["GATEWAY"]>,
    expectHtml: boolean,
  ) {
    const env: McpWorkerBindings = {
      ...bindings,
      GATEWAY: gateway,
    };
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    env.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    const session = await beginConsent(env);
    return app.request(
      origin + "/authorize",
      {
        method: "POST",
        headers: {
          origin,
          cookie: session.cookie,
          "content-type": "application/x-www-form-urlencoded",
          ...(expectHtml
            ? { accept: "text/html" }
            : { accept: "application/json" }),
        },
        body: new URLSearchParams({
          handle: session.handle,
          decision: "approve",
          credential: proof,
        }),
      },
      env,
      createExecutionContext(),
    );
  }

  it("keeps JSON access_denied while classifying HTML for auth and infrastructure failures", async () => {
    const cases: Array<{
      label: string;
      status: number;
      body: Record<string, unknown>;
      htmlTitle: string;
      avoidsRotateAdvice?: boolean;
    }> = [
      {
        label: "invalid token",
        status: 401,
        body: { error: { code: "AUTHENTICATION_FAILED", message: "nope" } },
        htmlTitle: "Access token rejected",
      },
      {
        label: "forbidden principal",
        status: 403,
        body: { error: { code: "AUTHORIZATION_FAILED", message: "denied" } },
        htmlTitle: "Authorization denied",
      },
      {
        label: "rate limited",
        status: 429,
        body: { error: { code: "RATE_LIMIT_EXCEEDED", message: "slow down" } },
        htmlTitle: "Authorization rate limited",
      },
      {
        label: "gateway unavailable",
        status: 503,
        body: { error: { code: "GATEWAY_UNAVAILABLE", message: "down" } },
        htmlTitle: "Authorization temporarily unavailable",
        avoidsRotateAdvice: true,
      },
      {
        label: "gateway timeout",
        status: 504,
        body: { error: { code: "PROVIDER_TIMEOUT", message: "timeout" } },
        htmlTitle: "Authorization verification timed out",
        avoidsRotateAdvice: true,
      },
    ];

    for (const entry of cases) {
      const gateway = {
        fetch: async () => Response.json(entry.body, { status: entry.status }),
      };
      const jsonResponse = await approveWithGateway(gateway, false);
      expect(jsonResponse.status, entry.label).toBe(entry.status);
      expect(await jsonResponse.json(), entry.label).toEqual({
        error: "access_denied",
      });

      const htmlResponse = await approveWithGateway(gateway, true);
      expect(htmlResponse.status, entry.label).toBe(entry.status);
      expect(htmlResponse.headers.get("content-type"), entry.label).toContain(
        "text/html",
      );
      const html = await htmlResponse.text();
      expect(html, entry.label).toContain(entry.htmlTitle);
      expect(html, entry.label).toContain(
        "Do not reuse this authorization page",
      );
      expect(html, entry.label).not.toContain(proof);
      expect(html, entry.label).not.toContain("stack");
      if (entry.avoidsRotateAdvice) {
        expect(html, entry.label).toContain("same Poros Access Token");
        expect(html, entry.label).not.toMatch(
          /Confirm the token with your Poros administrator/i,
        );
      }
    }

    const incompatibleGateway = {
      fetch: async () =>
        Response.json({
          ...caps,
          contractVersion: "2.0.0",
        }),
    };
    const incompatible = await approveWithGateway(incompatibleGateway, true);
    expect(incompatible.status).toBe(409);
    expect(await incompatible.text()).toContain(
      "Authorization service misconfigured",
    );
    const incompatibleJson = await approveWithGateway(
      incompatibleGateway,
      false,
    );
    expect(incompatibleJson.status).toBe(409);
    expect(await incompatibleJson.json()).toEqual({ error: "access_denied" });
  });
});

describe("Gemini-style OAuth compatibility (simulated; not a live Gemini session)", () => {
  async function pkce() {
    const verifier = "g".repeat(48);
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
    return { verifier, challenge };
  }

  async function withDelegationKeys(env: McpWorkerBindings) {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    env.MCP_DELEGATION_PRIVATE_JWK = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );
    return env;
  }

  function searchableCaps() {
    return {
      ...caps,
      providers: [
        {
          id: "mock",
          category: "fixture",
          operations: ["search"],
          capabilities: { pagination: true, filters: [] },
          available: true,
          requiresConfig: false,
          fixture: true,
          quotaUnits: { search: 1 },
        },
      ],
    };
  }

  function gatewayWithSearch(
    executeCount: { value: number },
    seenPaths: string[] = [],
  ) {
    const capabilities = searchableCaps();
    return {
      async fetch(input: RequestInfo | URL, init?: RequestInit) {
        const req = new Request(input, init);
        const path = new URL(req.url).pathname;
        seenPaths.push(`${req.method} ${path}`);
        const header = req.headers.get("authorization");
        if (path === "/health")
          return Response.json({
            status: "ok",
            apiVersion: "v1",
            contractVersion: "1.2.0",
          });
        if (
          header !== "Bearer " + proof &&
          !header?.startsWith("Poros-Delegation ")
        )
          return Response.json({ error: "unauthorized" }, { status: 401 });
        if (path === "/v1/capabilities") return Response.json(capabilities);
        if (path === "/v1/providers/mock/execute" && req.method === "POST") {
          executeCount.value += 1;
          return Response.json({
            requestId: `gw-exec-${executeCount.value}`,
            provider: "mock",
            operation: "search",
            data: {
              opportunities: [
                {
                  title: "Synthetic Platform Engineer",
                  language: "en",
                  company: "Synthetic Labs",
                  excerpt: "Remote TypeScript role.",
                  locations: ["Remote"],
                  remoteEligible: true,
                  geoRestrictions: null,
                  employmentTypes: ["full-time"],
                  salary: null,
                  requiredSkills: ["TypeScript"],
                  publishedAt: "2026-12-05T12:00:00Z",
                  updatedAt: null,
                  applicationUrl: "https://jobs.example.com/1",
                  visaSponsorship: null,
                  timezones: ["UTC"],
                  workingHourOverlap: null,
                  seniority: "senior",
                  fieldStates: { remoteEligible: "confirmed" },
                  sources: [
                    {
                      provider: "mock",
                      url: "https://jobs.example.com/1",
                      postingId: "1",
                      retrievedAt: "2026-12-06T00:00:00Z",
                      evidence: [
                        {
                          field: "remoteEligible",
                          excerpt: "Remote",
                          status: "confirmed",
                        },
                      ],
                    },
                  ],
                },
              ],
              nextCursor: null,
              errors: [],
              usage: {
                requests: 1,
                retries: 0,
                modelInvocations: 0,
                inputTokens: null,
                outputTokens: null,
                reportedCost: { amount: 0.01, currency: "USD" },
                estimatedCost: null,
              },
            },
            metadata: { durationMs: 10, quotaUnits: 1 },
          });
        }
        return new Response("Not found", { status: 404 });
      },
    };
  }

  async function registerAndAuthorize(
    env: McpWorkerBindings,
    scope: string,
    logs?: McpWorkerLogEntry[],
  ) {
    const localApp = createMcpWorkerApp(
      logs ? { logSink: (entry) => logs.push(entry) } : undefined,
    );
    const request = (path: string, init?: RequestInit) =>
      localApp.request(origin + path, init, env, createExecutionContext());
    const form = (
      path: string,
      fields: Record<string, string>,
      headers?: Record<string, string>,
    ) =>
      request(path, {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: headers ?? {},
      });

    const reg = await request("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Compatibility Fixture",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(reg.status).toBe(201);
    const client = (await reg.json<{ client_id: string }>()).client_id;
    const { verifier, challenge } = await pkce();
    const page = await request(
      "/authorize?" +
        new URLSearchParams({
          client_id: client,
          redirect_uri: redirect,
          response_type: "code",
          scope,
          resource,
          state: "gemini-sim",
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
    );
    const html = await page.text();
    const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
    expect(handle).toBeTruthy();
    const approved = await form(
      "/authorize",
      { handle: handle!, decision: "approve", credential: proof },
      {
        origin,
        cookie: page.headers.get("set-cookie")!.split(";")[0]!,
      },
    );
    const approvedHtml = await approved.text();
    const callback = await expectCompletion(approved, approvedHtml);
    const tokens = await (
      await form("/oauth/token", {
        grant_type: "authorization_code",
        code: callback.searchParams.get("code")!,
        client_id: client,
        resource,
        redirect_uri: redirect,
        code_verifier: verifier,
      })
    ).json<{ access_token: string; refresh_token?: string; scope?: string }>();
    return { request, form, client, html, tokens, scope };
  }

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

  it("enforces refresh token eligibility and execution permissions across all four valid scope combinations and rejects invalid scopes", async () => {
    const executeCount = { value: 0 };
    const env = await withDelegationKeys({
      ...bindings,
      GATEWAY: gatewayWithSearch(executeCount),
    });

    const cases = [
      {
        scope: "poros:read",
        expectRefresh: false,
        expectSearchOk: false,
        expectConsentOffline: false,
      },
      {
        scope: "poros:read poros:search",
        expectRefresh: false,
        expectSearchOk: true,
        expectConsentOffline: false,
      },
      {
        scope: "poros:read offline_access",
        expectRefresh: true,
        expectSearchOk: false,
        expectConsentOffline: true,
      },
      {
        scope: "poros:read poros:search offline_access",
        expectRefresh: true,
        expectSearchOk: true,
        expectConsentOffline: true,
      },
    ] as const;

    let expectedExecutes = 0;
    for (const tc of cases) {
      const { request, html, tokens } = await registerAndAuthorize(
        env,
        tc.scope,
      );
      expect(html.includes("offline_access"), tc.scope).toBe(
        tc.expectConsentOffline,
      );
      if (tc.expectConsentOffline) {
        expect(html).toContain("Maintain connection");
        expect(html).toContain("revoke this authorization");
      } else {
        expect(html).not.toContain("Maintain connection");
      }

      expect(Boolean(tokens.access_token), tc.scope).toBe(true);
      expect(Boolean(tokens.refresh_token), tc.scope).toBe(tc.expectRefresh);
      expect(tokens.scope?.split(" ").sort(), tc.scope).toEqual(
        tc.scope.split(" ").sort(),
      );

      // All valid combinations can initialize, list tools, and validate requests.
      const initRes = await request("/mcp", {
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
            clientInfo: { name: "scope-matrix-client", version: "1" },
          },
        }),
      });
      expect(initRes.status, `${tc.scope} initialize`).toBe(200);

      const validateRes = await request("/mcp", {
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
            name: "poros_validate_request",
            arguments: { query: "Platform Engineer", providers: ["mock"] },
          },
        }),
      });
      expect(validateRes.status, `${tc.scope} validate`).toBe(200);

      const searchRes = await request("/mcp", {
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
            arguments: { query: "Platform Engineer", providers: ["mock"] },
          },
        }),
      });
      if (tc.expectSearchOk) {
        expectedExecutes += 1;
        expect(searchRes.status, `${tc.scope} search`).toBe(200);
        expect(executeCount.value).toBe(expectedExecutes);
      } else {
        expect(searchRes.status, `${tc.scope} search`).toBe(403);
        const challengeHeader = searchRes.headers.get("www-authenticate") ?? "";
        expect(challengeHeader).toContain('error="insufficient_scope"');
        expect(challengeHeader).toContain('scope="poros:read poros:search"');
        expect(challengeHeader).not.toContain("offline_access");
      }
    }

    // Unknown or missing-read scopes are rejected at /authorize with invalid_scope.
    const regRes = await app.request(
      origin + "/oauth/register",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Invalid Scope Client",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
        }),
      },
      env,
      createExecutionContext(),
    );
    const { client_id: clientId } = await regRes.json<{ client_id: string }>();
    const verifier = "i".repeat(48);
    const codeChallenge = btoa(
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

    for (const badScope of [
      "poros:search",
      "offline_access",
      "poros:read unknown:scope",
    ]) {
      const rejected = await app.request(
        origin +
          "/authorize?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            response_type: "code",
            scope: badScope,
            resource,
            state: "bad-scope",
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
        undefined,
        env,
        createExecutionContext(),
      );
      expect(rejected.status, badScope).toBe(303);
      expect(
        new URL(rejected.headers.get("location")!).searchParams.get("error"),
        badScope,
      ).toBe("invalid_scope");
    }
  });

  it("emits safe token issuance and refresh telemetry without leaking secrets or fabricating values on failures", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const loggedApp = createMcpWorkerApp({
      logSink: (entry) => logs.push(entry),
    });
    const env = await withDelegationKeys({ ...bindings });
    const req = (path: string, init?: RequestInit) =>
      loggedApp.request(origin + path, init, env, createExecutionContext());

    // Register a confidential client so client_secret leakage is also tested.
    const reg = await req("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Telemetry Client",
        redirect_uris: [redirect],
        token_endpoint_auth_method: "client_secret_basic",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
    expect(reg.status).toBe(201);
    const { client_id: clientId, client_secret: clientSecret } =
      await reg.json<{ client_id: string; client_secret: string }>();
    const basicAuth =
      "Basic " +
      btoa(
        `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`,
      );

    const sensitiveValues: string[] = [proof, clientSecret];

    const authorizeAndExchange = async (
      scope: string,
      stateValue: string,
      verifier: string,
      exchangeVerifierOverride?: string,
    ) => {
      sensitiveValues.push(stateValue, verifier);
      const codeChallenge = btoa(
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
      const page = await req(
        "/authorize?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            response_type: "code",
            scope,
            resource,
            state: stateValue,
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
      );
      const html = await page.text();
      const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
      const approved = await req("/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
          cookie: page.headers.get("set-cookie")!.split(";")[0]!,
        },
        body: new URLSearchParams({
          decision: "approve",
          handle: handle!,
          credential: proof,
        }),
      });
      const callback = await expectCompletion(approved, await approved.text());
      const code = callback.searchParams.get("code")!;
      sensitiveValues.push(code);
      const exchanged = await req("/oauth/token", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: basicAuth,
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          resource,
          redirect_uri: redirect,
          code_verifier: exchangeVerifierOverride ?? verifier,
        }),
      });
      return exchanged;
    };

    // 1. Authorization code exchange WITH offline_access
    const withOfflineRes = await authorizeAndExchange(
      "poros:read poros:search offline_access",
      "telemetry-state-with-offline",
      "v".repeat(48),
    );
    expect(withOfflineRes.status).toBe(200);
    const withOfflineTokens = await withOfflineRes.json<{
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    }>();
    expect(withOfflineTokens.refresh_token).toBeTruthy();
    sensitiveValues.push(
      withOfflineTokens.access_token,
      withOfflineTokens.refresh_token!,
    );

    const issuedWithOffline = logs.find(
      (entry) =>
        entry.event === "mcp.oauth.token.issued" &&
        entry.refreshTokenIssued === true,
    );
    expect(issuedWithOffline).toMatchObject({
      event: "mcp.oauth.token.issued",
      status: 200,
      oauthGrantType: "authorization_code",
      refreshTokenIssued: true,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: true,
    });

    // 2. Authorization code exchange WITHOUT offline_access (access-token-only)
    const withoutOfflineRes = await authorizeAndExchange(
      "poros:read poros:search",
      "telemetry-state-access-only",
      "w".repeat(48),
    );
    expect(withoutOfflineRes.status).toBe(200);
    const withoutOfflineTokens = await withoutOfflineRes.json<{
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    }>();
    expect(withoutOfflineTokens.refresh_token).toBeUndefined();
    sensitiveValues.push(withoutOfflineTokens.access_token);

    const issuedWithoutOffline = logs.find(
      (entry) =>
        entry.event === "mcp.oauth.token.issued" &&
        entry.refreshTokenIssued === false,
    );
    expect(issuedWithoutOffline).toMatchObject({
      event: "mcp.oauth.token.issued",
      status: 200,
      oauthGrantType: "authorization_code",
      refreshTokenIssued: false,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: false,
    });

    // 3. Refresh token exchange preserves mcp.oauth.token.refreshed and exposes safe diagnostics
    const refreshedRes = await req("/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        authorization: basicAuth,
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: withOfflineTokens.refresh_token!,
        resource,
      }),
    });
    expect(refreshedRes.status).toBe(200);
    const refreshedTokens = await refreshedRes.json<{
      access_token: string;
      refresh_token: string;
    }>();
    sensitiveValues.push(
      refreshedTokens.access_token,
      refreshedTokens.refresh_token,
    );

    const refreshedLog = logs.find(
      (entry) => entry.event === "mcp.oauth.token.refreshed",
    );
    expect(refreshedLog).toMatchObject({
      event: "mcp.oauth.token.refreshed",
      status: 200,
      oauthGrantType: "refresh_token",
      refreshTokenIssued: true,
      accessTokenExpiresIn: 900,
      offlineAccessGranted: true,
    });

    // 4. Failed exchange (wrong PKCE verifier) never emits mcp.oauth.token.issued
    const issuedCountBeforeFail = logs.filter(
      (entry) => entry.event === "mcp.oauth.token.issued",
    ).length;
    const failedRes = await authorizeAndExchange(
      "poros:read poros:search offline_access",
      "telemetry-state-pkce-fail",
      "y".repeat(48),
      "z".repeat(48),
    );
    expect(failedRes.status).toBe(400);
    expect(
      logs.filter((entry) => entry.event === "mcp.oauth.token.issued").length,
    ).toBe(issuedCountBeforeFail);
    const failedLog = logs.find(
      (entry) =>
        entry.event === "mcp.oauth.error" &&
        entry.oauthGrantType === "authorization_code" &&
        entry.status === 400,
    );
    expect(failedLog).toBeDefined();
    expect(failedLog?.refreshTokenIssued).toBeUndefined();
    expect(failedLog?.offlineAccessGranted).toBeUndefined();
    expect(failedLog?.accessTokenExpiresIn).toBeUndefined();

    // 5. No sensitive credentials, tokens, codes, verifiers, or state appear in any log entry
    const serializedLogs = JSON.stringify(logs);
    for (const secret of sensitiveValues) {
      expect(serializedLogs).not.toContain(secret);
    }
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

  it("reports accurate poros_get_capabilities authentication metadata across bearer, oauth, and hybrid modes", async () => {
    const parseMcpToolPayload = async (response: Response) => {
      const raw = await response.text();
      const dataLine = raw
        .split("\n")
        .find((line) => line.startsWith("data: "));
      const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as {
        result: {
          content: { type: string; text: string }[];
          structuredContent: {
            authentication: {
              required: boolean;
              scheme: string;
              credentialSource: string;
              oauthSupported: boolean;
              oauthExtensionBoundary: string;
            };
          };
        };
      };
      return rpc.result;
    };

    const callCapabilities = async (
      targetEnv: McpWorkerBindings,
      bearerToken: string,
    ) => {
      const response = await app.request(
        origin + "/mcp",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + bearerToken,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "poros_get_capabilities", arguments: {} },
          }),
        },
        targetEnv,
        createExecutionContext(),
      );
      expect(response.status).toBe(200);
      return parseMcpToolPayload(response);
    };

    const registerAndExchange = async (targetEnv: McpWorkerBindings) => {
      const req = (path: string, init?: RequestInit) =>
        app.request(origin + path, init, targetEnv, createExecutionContext());
      const reg = await req("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Auth Matrix Client",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
        }),
      });
      const { client_id: clientId } = await reg.json<{ client_id: string }>();
      const verifier = "c".repeat(48);
      const codeChallenge = btoa(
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
      const page = await req(
        "/authorize?" +
          new URLSearchParams({
            client_id: clientId,
            redirect_uri: redirect,
            response_type: "code",
            scope: "poros:read poros:search",
            resource,
            state: "cap-matrix",
            code_challenge: codeChallenge,
            code_challenge_method: "S256",
          }),
      );
      const html = await page.text();
      const handle = html.match(/name="handle"\s+value="([^"]+)"/)?.[1];
      const approved = await req("/authorize", {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin,
          cookie: page.headers.get("set-cookie")!.split(";")[0]!,
        },
        body: new URLSearchParams({
          decision: "approve",
          handle: handle!,
          credential: proof,
        }),
      });
      const callback = await expectCompletion(approved, await approved.text());
      const exchanged = await req("/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          client_id: clientId,
          resource,
          redirect_uri: redirect,
          code_verifier: verifier,
        }),
      });
      expect(exchanged.status).toBe(200);
      return (await exchanged.json<{ access_token: string }>()).access_token;
    };

    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected key pair");
    const privateJwk = JSON.stringify(
      await crypto.subtle.exportKey("jwk", keys.privateKey),
    );

    // 1. MCP Worker bearer mode
    const bearerEnv: McpWorkerBindings = {
      ...bindings,
      MCP_AUTH_MODE: "bearer",
    };
    const bearerCaps = await callCapabilities(bearerEnv, proof);
    expect(bearerCaps.structuredContent.authentication).toMatchObject({
      required: true,
      scheme: "bearer-token",
      credentialSource: "http-authorization-header",
      oauthSupported: false,
    });
    expect(bearerCaps.content[0]?.text).toContain("scheme=bearer-token");
    expect(bearerCaps.content[0]?.text).toContain("oauthSupported=false");
    expect(
      bearerCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("v0.3");
    expect(
      bearerCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("OIDC");

    // 2. MCP Worker oauth mode
    const oauthEnv: McpWorkerBindings = {
      ...bindings,
      MCP_AUTH_MODE: "oauth",
      MCP_DELEGATION_PRIVATE_JWK: privateJwk,
    };
    const oauthToken = await registerAndExchange(oauthEnv);
    const oauthCaps = await callCapabilities(oauthEnv, oauthToken);
    expect(oauthCaps.structuredContent.authentication).toMatchObject({
      required: true,
      scheme: "oauth",
      credentialSource: "http-authorization-header",
      oauthSupported: true,
    });
    expect(oauthCaps.content[0]?.text).toContain("scheme=oauth");
    expect(oauthCaps.content[0]?.text).toContain("oauthSupported=true");
    expect(
      oauthCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).toContain("OAuth 2.1");
    expect(
      oauthCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("v0.3");
    expect(
      oauthCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("OIDC");

    // 3. MCP Worker hybrid mode — both Bearer caller and OAuth caller report oauthSupported: true
    const hybridEnv: McpWorkerBindings = {
      ...bindings,
      MCP_AUTH_MODE: "hybrid",
      MCP_LEGACY_TOKEN_DIGESTS: await digest(proof),
      MCP_DELEGATION_PRIVATE_JWK: privateJwk,
    };
    const hybridBearerCaps = await callCapabilities(hybridEnv, proof);
    expect(hybridBearerCaps.structuredContent.authentication).toMatchObject({
      required: true,
      scheme: "bearer-token",
      credentialSource: "http-authorization-header",
      oauthSupported: true,
    });
    expect(hybridBearerCaps.content[0]?.text).toContain("scheme=bearer-token");
    expect(hybridBearerCaps.content[0]?.text).toContain("oauthSupported=true");
    expect(
      hybridBearerCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("v0.3");
    expect(
      hybridBearerCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("OIDC");

    const hybridOAuthToken = await registerAndExchange(hybridEnv);
    const hybridOAuthCaps = await callCapabilities(hybridEnv, hybridOAuthToken);
    expect(hybridOAuthCaps.structuredContent.authentication).toMatchObject({
      required: true,
      scheme: "oauth",
      credentialSource: "http-authorization-header",
      oauthSupported: true,
    });
    expect(hybridOAuthCaps.content[0]?.text).toContain("scheme=oauth");
    expect(hybridOAuthCaps.content[0]?.text).toContain("oauthSupported=true");
    expect(
      hybridOAuthCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("v0.3");
    expect(
      hybridOAuthCaps.structuredContent.authentication.oauthExtensionBoundary,
    ).not.toContain("OIDC");
  });
});
