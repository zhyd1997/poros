import { createExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { McpWorkerBindings } from "../src/types.js";
import { origin, redirect, app, bindings, call } from "./oauth-helpers.js";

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
});
