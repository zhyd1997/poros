import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { coordinator, digest } from "../src/oauth-provider.js";
import { OAUTH_UI_CSS, oauthUiStyleHash } from "../src/ui/styles.js";
import {
  origin,
  redirect,
  resource,
  proof,
  app,
  bindings,
  call,
  post,
  expectCompletion,
} from "./oauth-helpers.js";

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
      "/.well-known/oauth-protected-resource/mcp",
    );
    expect(unauthChallenge).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access"`,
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
      expect(response.headers.get("www-authenticate")).not.toContain(
        "offline_access",
      );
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
    for (const scope of [
      "poros:read unknown",
      "offline_access",
      "poros:search",
    ]) {
      const invalidScope = new URLSearchParams(query);
      invalidScope.set("scope", scope);
      const denied = await call("/authorize?" + invalidScope);
      expect(denied.status).toBe(303);
      expect(
        new URL(denied.headers.get("location")!).searchParams.get("error"),
      ).toBe("invalid_scope");
    }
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
});
