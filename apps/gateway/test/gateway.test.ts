import {
  delegationBodyHash,
  signDelegation,
} from "@workspace/gateway-contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import {
  ACTIVE_TOKEN,
  DISABLED_TOKEN,
  EXPIRED_TOKEN,
  FIXED_NOW,
  RESTRICTED_TOKEN,
  REVOKED_TOKEN,
  buildTestPrincipals,
} from "./gateway-helpers.js";

describe("Gateway health, authentication, and request validation", () => {
  it("serves minimal /health and OpenAPI 3.1 contract without exposing internal state", async () => {
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      logSink: () => {},
    });

    const health = await app.fetch(
      new Request("https://gateway.test/health"),
      env,
    );
    expect(health.status).toBe(200);
    expect(health.headers.get("x-request-id")).toBeTruthy();
    expect(health.headers.get("cache-control")).toBe("no-store");
    const healthBody = (await health.json()) as Record<string, unknown>;
    expect(healthBody).toMatchObject({
      status: "ok",
      apiVersion: "v1",
      service: "poros-gateway",
      appVersion: "0.5.5",
      contractVersion: "1.2.0",
    });
    if (healthBody.workerVersionId !== undefined) {
      expect(typeof healthBody.workerVersionId).toBe("string");
    }

    const specRes = await app.fetch(
      new Request("https://gateway.test/v1/openapi.json"),
      env,
    );
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/v1/providers/{providerId}/execute"]).toBeDefined();
  });

  it("enforces authentication, token revocation/expiry, query-param rejection, and authorization before upstream calls", async () => {
    let upstreamCalls = 0;
    const logs: string[] = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
      logSink: (_level, line) => logs.push(line),
    });

    // Unauthenticated
    const unauth = await app.fetch(
      new Request("https://gateway.test/v1/capabilities"),
      env,
    );
    expect(unauth.status).toBe(401);

    // Revoked, expired, disabled, and unknown tokens all rejected with 401
    for (const badToken of [
      REVOKED_TOKEN,
      EXPIRED_TOKEN,
      DISABLED_TOKEN,
      "pgw_unknown_token_0123456789abcdef",
    ]) {
      const res = await app.fetch(
        new Request("https://gateway.test/v1/providers/exa/execute", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + badToken,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "search",
            input: { query: { text: "React" }, limit: 5 },
          }),
        }),
        env,
      );
      expect(res.status).toBe(401);
    }

    // Token passed in query parameter is rejected immediately with 400
    const queryTokenRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities?token=" + ACTIVE_TOKEN),
      env,
    );
    expect(queryTokenRes.status).toBe(400);

    // Restricted principal gets scoped capabilities and 403 on unauthorized provider
    const capRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + RESTRICTED_TOKEN },
      }),
      env,
    );
    expect(capRes.status).toBe(200);
    const caps = (await capRes.json()) as {
      principalId: string;
      providers: { id: string }[];
    };
    expect(caps.principalId).toBe("agent-greenhouse-only");
    expect(caps.providers.map((p) => p.id)).toEqual(["greenhouse"]);

    const forbiddenRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + RESTRICTED_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(forbiddenRes.status).toBe(403);
    expect(upstreamCalls).toBe(0);

    // None of the logs contain any Bearer tokens
    for (const line of logs) {
      expect(line).not.toContain(ACTIVE_TOKEN);
      expect(line).not.toContain(RESTRICTED_TOKEN);
      expect(line).not.toContain(REVOKED_TOKEN);
    }
  });

  it("revalidates delegated principal status, body and provider permissions before dispatch", async () => {
    const keys = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in keys)) throw new Error("Expected keypair");
    const iss = "https://mcp.example",
      aud = "test-gateway";
    const bindings = {
      ...env,
      GATEWAY_DELEGATION_KEYS: JSON.stringify({
        one: await crypto.subtle.exportKey("jwk", keys.publicKey),
      }),
      GATEWAY_DELEGATION_ISSUER: iss,
      GATEWAY_DELEGATION_AUDIENCE: aud,
    };
    const principalConfig = await buildTestPrincipals();
    let calls = 0;
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principalConfig,
      logSink: () => {},
      fetch: async () => {
        calls++;
        return new Response("{}");
      },
    });
    const exported = await crypto.subtle.exportKey("jwk", keys.privateKey);
    if (exported instanceof ArrayBuffer) throw new Error("Expected JWK");
    const priv = exported;
    const body = JSON.stringify({
      operation: "search",
      input: { query: { text: "Engineer" }, limit: 3 },
    });
    async function send(sub: string, sent = body) {
      const path = "/v1/providers/exa/execute";
      const authorization = await signDelegation(
        {
          iss,
          aud,
          sub,
          kid: "one",
          path,
          body: await delegationBodyHash(body),
          scope: "poros:search",
          method: "POST",
          exp: FIXED_NOW().getTime() + 10000,
        },
        priv,
      );
      return app.fetch(
        new Request("https://gateway.test" + path, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body: sent,
        }),
        bindings,
      );
    }
    expect((await send("agent-full", "{}")).status).toBe(401);
    expect((await send("agent-greenhouse-only")).status).toBe(403);
    for (const id of [
      "agent-revoked",
      "agent-disabled",
      "agent-expired",
      "unknown",
    ])
      expect((await send(id)).status).toBe(401);
    expect(calls).toBe(0);
  });

  it("rejects arbitrary upstream URLs, headers, credential overrides, and oversized payloads before dispatch", async () => {
    let upstreamCalls = 0;
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async () => {
        upstreamCalls++;
        return new Response("{}", { status: 200 });
      },
      logSink: () => {},
    });

    const badPayloads = [
      {
        operation: "search",
        upstreamUrl: "https://attacker.invalid",
        input: { query: { text: "React" } },
      },
      {
        operation: "search",
        input: {
          query: { text: "React" },
          options: { baseUrl: "https://attacker.invalid" },
        },
      },
      {
        operation: "search",
        input: {
          query: { text: "React" },
          options: { headers: { Authorization: "Bearer stolen" } },
        },
      },
      {
        operation: "search",
        input: {
          query: { text: "React" },
          options: { credentialBinding: "SECRET_EXA_API_KEY" },
        },
      },
    ];

    for (const payload of badPayloads) {
      const res = await app.fetch(
        new Request("https://gateway.test/v1/providers/exa/execute", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + ACTIVE_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        env,
      );
      expect(res.status).toBe(400);
    }

    // Oversized body (> 64 KiB) returns 413
    const hugeRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "a".repeat(70_000) } },
        }),
      }),
      env,
    );
    expect(hugeRes.status).toBe(413);
    expect(upstreamCalls).toBe(0);
  });
});
