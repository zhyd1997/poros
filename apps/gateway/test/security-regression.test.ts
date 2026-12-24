import {
  delegationBodyHash,
  signDelegation,
} from "@workspace/gateway-contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { type PrincipalsConfig } from "../src/auth/principals.js";
import {
  REVOKED_TOKEN,
  EXPIRED_TOKEN,
  FIXED_NOW,
  makeSigningKeys,
  buildPrincipals,
} from "./security-regression-helpers.js";

describe("Gateway Security Regression Suite (v0.5.0)", () => {
  it("rejects missing, malformed, oversized, expired, and revoked Bearer credentials without leaking secrets to logs", async () => {
    const logs: unknown[] = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildPrincipals(),
      logSink: (entry) => logs.push(entry),
    });

    const cases: Array<{ name: string; headers: Record<string, string> }> = [
      { name: "missing header", headers: {} },
      {
        name: "basic auth scheme",
        headers: { Authorization: "Basic dXNlcjpwYXNz" },
      },
      {
        name: "oversized bearer",
        headers: { Authorization: `Bearer ${"a".repeat(2048)}` },
      },
      {
        name: "expired token",
        headers: { Authorization: `Bearer ${EXPIRED_TOKEN}` },
      },
      {
        name: "revoked token",
        headers: { Authorization: `Bearer ${REVOKED_TOKEN}` },
      },
    ];

    for (const c of cases) {
      const res = await app.request(
        "http://gateway.test/v1/capabilities",
        { method: "GET", headers: c.headers },
        { ...env, GATEWAY_ENABLE_MOCK_PROVIDER: "true" },
      );
      expect(res.status, c.name).toBe(401);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("AUTHENTICATION_FAILED");
    }

    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(EXPIRED_TOKEN);
    expect(serializedLogs).not.toContain(REVOKED_TOKEN);
  });

  it("enforces delegation cryptographic, audience, method, path, body-hash, TTL, and public-only JWK ring checks", async () => {
    const { privateJwk, publicJwk } = await makeSigningKeys();
    const otherKeys = await makeSigningKeys();
    const basePrincipals = await buildPrincipals();
    const principalsConfig: PrincipalsConfig = {
      ...basePrincipals,
      principals: basePrincipals.principals.map((p) =>
        p.id === "sec-agent-full" ? { ...p, dailyQuotaUnits: 5 } : p,
      ),
    };
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig,
    });

    const bodyText = JSON.stringify({
      operation: "search",
      input: { query: { text: "Frontend" }, limit: 5 },
    });
    const validHash = await delegationBodyHash(bodyText);
    const expMs = FIXED_NOW().getTime() + 20_000;
    const validRing = JSON.stringify({ "kid-1": publicJwk });

    const envWithDelegation = {
      ...env,
      GATEWAY_ENABLE_MOCK_PROVIDER: "true",
      GATEWAY_DELEGATION_KEYS: validRing,
      GATEWAY_DELEGATION_ISSUER: "https://mcp.poros.test",
      GATEWAY_DELEGATION_AUDIENCE: "poros-gateway",
    };

    const baseClaims = {
      iss: "https://mcp.poros.test",
      aud: "poros-gateway",
      sub: "sec-agent-full",
      kid: "kid-1",
      exp: expMs,
      method: "POST" as const,
      path: "/v1/providers/mock/execute",
      body: validHash,
      scope: "poros:search" as const,
    };

    // 1. Valid delegation succeeds.
    const goodHeader = await signDelegation(baseClaims, privateJwk);
    const goodRes = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: goodHeader,
          "Content-Type": "application/json",
        },
        body: bodyText,
      },
      envWithDelegation,
    );
    expect(goodRes.status).toBe(200);

    // 1b. Pretty-printed JSON body matches the hash of the exact wire text (not re-serialized JSON).
    const prettyBodyText = JSON.stringify(
      { operation: "search", input: { query: { text: "Frontend" }, limit: 5 } },
      null,
      2,
    );
    const prettyHeader = await signDelegation(
      { ...baseClaims, body: await delegationBodyHash(prettyBodyText) },
      privateJwk,
    );
    const prettyRes = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: prettyHeader,
          "Content-Type": "application/json",
        },
        body: prettyBodyText,
      },
      envWithDelegation,
    );
    expect(prettyRes.status).toBe(200);

    // 1c. UTF-8 BOM and Unicode / escaped JSON wire bytes match exact raw byte hashes.
    const bomBodyBytes = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(
        '{"operation":"search","input":{"query":{"text":"Caf\\u00e9 \u4e2d\u6587"},"limit":5}}',
      ),
    ]);
    const bomHeader = await signDelegation(
      { ...baseClaims, body: await delegationBodyHash(bomBodyBytes) },
      privateJwk,
    );
    const bomRes = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: bomHeader,
          "Content-Type": "application/json",
        },
        body: bomBodyBytes,
      },
      envWithDelegation,
    );
    expect(bomRes.status).toBe(200);

    // 1d. Invalid UTF-8 bytes are rejected fail-closed with 400.
    const invalidUtf8 = new Uint8Array([0x7b, 0xff, 0xfe, 0x7d]);
    const invalidUtf8Header = await signDelegation(
      { ...baseClaims, body: await delegationBodyHash(invalidUtf8) },
      privateJwk,
    );
    const invalidUtf8Res = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: invalidUtf8Header,
          "Content-Type": "application/json",
        },
        body: invalidUtf8,
      },
      envWithDelegation,
    );
    expect(invalidUtf8Res.status).toBe(400);

    // 2. Tampered body hash rejected (401).
    const tamperedBody = JSON.stringify({
      operation: "search",
      input: { query: { text: "Tampered" }, limit: 5 },
    });
    const tamperRes = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: goodHeader,
          "Content-Type": "application/json",
        },
        body: tamperedBody,
      },
      envWithDelegation,
    );
    expect(tamperRes.status).toBe(401);

    // 3. Wrong audience, expired, >30s TTL, wrong signing key, read-only scope, and path mismatch all fail closed.
    const badDelegations = [
      await signDelegation({ ...baseClaims, aud: "wrong-aud" }, privateJwk),
      await signDelegation(
        { ...baseClaims, exp: FIXED_NOW().getTime() - 1_000 },
        privateJwk,
      ),
      await signDelegation(
        { ...baseClaims, exp: FIXED_NOW().getTime() + 60_000 },
        privateJwk,
      ),
      await signDelegation(baseClaims, otherKeys.privateJwk),
      await signDelegation({ ...baseClaims, scope: "poros:read" }, privateJwk),
      await signDelegation(
        { ...baseClaims, path: "/v1/capabilities" },
        privateJwk,
      ),
    ];
    for (const badAuth of badDelegations) {
      const res = await app.request(
        "http://gateway.test/v1/providers/mock/execute",
        {
          method: "POST",
          headers: {
            Authorization: badAuth,
            "Content-Type": "application/json",
          },
          body: bodyText,
        },
        envWithDelegation,
      );
      expect([401, 403]).toContain(res.status);
    }

    // 4. Key ring mistakenly containing private JWK parameter "d" MUST be rejected fail-closed.
    const unsafeRingEnv = {
      ...envWithDelegation,
      GATEWAY_DELEGATION_KEYS: JSON.stringify({ "kid-1": privateJwk }),
    };
    const unsafeRingRes = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: goodHeader,
          "Content-Type": "application/json",
        },
        body: bodyText,
      },
      unsafeRingEnv,
    );
    expect(unsafeRingRes.status).toBe(401);
  });
});
