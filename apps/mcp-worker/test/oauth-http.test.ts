import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";
import {
  origin,
  redirect,
  resource,
  app,
  bindings,
  call,
} from "./oauth-helpers.js";

describe("OAuth registration and HTTP edge cases", () => {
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
});
