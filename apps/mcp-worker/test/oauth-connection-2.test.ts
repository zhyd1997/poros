import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { OAUTH_UI_CSS, oauthUiStyleHash } from "../src/ui/styles.js";
import {
  assertHostileDeny,
  assertRejectedCredential,
  bearerMcpInit,
  consentCopy,
  cookieFrom,
  handleFromHtml,
  installDelegationKey,
  mcpInitializeBody,
  pkcePair,
  publicClientRegistration,
  searchCallBody,
} from "./fixtures/oauth-connection-fixtures.js";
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

describe("OAuth connection (2)", () => {
  it("binds consent, code exchange, refresh and revocation to a registered client", async () => {
    await installDelegationKey();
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
    const invalidRegistration = (body: Record<string, unknown>) =>
      call("/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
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
    expect(unauthChallenge).toBe(
      `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="poros:read poros:search offline_access"`,
    );
    const reg = await call("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(publicClientRegistration),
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
    const { verifier, challenge } = await pkcePair();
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
    for (const snippet of consentCopy) expect(denyHtml).toContain(snippet);
    const styleContent = denyHtml.match(/<style>([\s\S]*?)<\/style>/)?.[1];
    expect(styleContent).toBe(OAUTH_UI_CSS);
    expect(styleHash.startsWith("sha256-")).toBe(true);
    const denied = await post(
      "/authorize",
      { decision: "deny", handle: handleFromHtml(denyHtml)! },
      { origin, cookie: cookieFrom(denyPage) },
    );
    const deniedHtml = await denied.text();
    const deniedCallback = await expectCompletion(denied, deniedHtml);
    expect(deniedHtml).toContain("Authorization cancelled");
    expect(deniedCallback.searchParams.get("error")).toBe("access_denied");
    expect(deniedCallback.searchParams.get("state")).toBe("client-state");
    expect(deniedCallback.origin + deniedCallback.pathname).toBe(redirect);
    await assertHostileDeny(query);
    await assertRejectedCredential(query);
    const page = await call("/authorize?" + query);
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    const handle = handleFromHtml(await page.text());
    expect(handle).toBeTruthy();
    const cookie = cookieFrom(page);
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
      { origin: "https://other.example", cookie },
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
      call("/mcp", bearerMcpInit(token, mcpInitializeBody()));
    expect((await use(tokens.access_token)).status).toBe(200);
    const wrongHost = await app.request(
      "https://other.example/mcp",
      bearerMcpInit(tokens.access_token, mcpInitializeBody()),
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
    const rotated = await post("/oauth/token", {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: client,
      resource,
      scope: "poros:read offline_access",
    });
    expect(rotated.status).toBe(200);
    const next = await rotated.json<{
      refresh_token: string;
      access_token: string;
    }>();
    const limited = await call(
      "/mcp",
      bearerMcpInit(next.access_token, searchCallBody),
    );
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
