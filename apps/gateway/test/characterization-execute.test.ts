import {
  delegationBodyHash,
  signDelegation,
} from "@workspace/gateway-contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import type { QuotaService } from "../src/quota/service.js";

const TOKEN_FULL = "pgw_char_full_token_0123456789abcdef";
const TOKEN_GH = "pgw_char_gh_only_token_0123456789abcd";
const FIXED_NOW = () => new Date("2026-12-06T12:00:00Z");

async function buildPrincipals(): Promise<PrincipalsConfig> {
  return {
    schemaVersion: 1,
    principals: [
      {
        id: "char-full",
        enabled: true,
        tokenSha256: await sha256Hex(TOKEN_FULL),
        allowedProviders: ["exa", "greenhouse", "mock", "openai-compatible"],
        allowedOperations: ["search", "expand"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 100,
      },
      {
        id: "char-gh-only",
        enabled: true,
        tokenSha256: await sha256Hex(TOKEN_GH),
        allowedProviders: ["greenhouse"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
    ],
  };
}

function createSpyQuotaService() {
  const reservations: Array<{ reservationId: string; units: number }> = [];
  const outcomes: Array<{ reservationId: string; outcome: string }> = [];
  const service: QuotaService = {
    async reserve(input) {
      reservations.push({
        reservationId: input.reservationId,
        units: input.units,
      });
      return {
        allowed: true,
        alreadyReserved: false,
        bucketDate: "2026-12-06",
        resetAt: "2026-12-07T00:00:00.000Z",
        principalRemaining: 99,
        providerRemaining: 99,
      };
    },
    async markOutcome(reservationId, outcome) {
      outcomes.push({ reservationId, outcome });
    },
  };
  return { service, reservations, outcomes };
}

describe("Gateway execute pipeline characterization", () => {
  it("enforces authorization and validation strictly before quota reservation and upstream fetch", async () => {
    const quota = createSpyQuotaService();
    let fetchCalls = 0;
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildPrincipals(),
      quotaService: quota.service,
      credentialResolver: createStaticCredentialResolver({
        exa: {
          kind: "api-key",
          values: { EXA_API_KEY: "exa_secret_char_value_12345" },
        },
      }),
      fetch: async () => {
        fetchCalls++;
        return new Response("unexpected", { status: 500 });
      },
      logSink: () => {},
    });

    const r401 = await app.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, cursor: null, limit: 10 },
        }),
      }),
      env,
    );
    expect(r401.status).toBe(401);

    const r403 = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN_GH}`,
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, cursor: null, limit: 10 },
        }),
      }),
      env,
    );
    expect(r403.status).toBe(403);

    const r400 = await app.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN_GH}`,
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: "Engineer" },
            cursor: null,
            limit: 10,
            options: { boards: [] },
          },
        }),
      }),
      env,
    );
    expect(r400.status).toBe(400);
    expect(quota.reservations).toHaveLength(0);
    expect(fetchCalls).toBe(0);
  });

  it("uses requestId as reservationId, marks completed/failed_upstream, and redacts secrets", async () => {
    const quota = createSpyQuotaService();
    const secret = "exa_super_secret_token_987654";
    let mode: "ok" | "fail" = "ok";
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildPrincipals(),
      quotaService: quota.service,
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: secret } },
      }),
      fetch: async () => {
        if (mode === "fail") {
          return new Response(`upstream exploded with ${secret}`, {
            status: 503,
          });
        }
        return Response.json({
          results: [
            {
              url: "https://boards.greenhouse.io/acme/jobs/1",
              title: "Software Engineer",
              text: "Remote TypeScript role",
            },
            {
              url: "https://boards.greenhouse.io/acme/jobs/2",
              title: "Staff Engineer",
              text: `Leak attempt ${secret}`,
            },
          ],
        });
      },
      logSink: () => {},
    });

    const okRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN_FULL}`,
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, cursor: null, limit: 5 },
        }),
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain(secret);
    const okJson = JSON.parse(okText) as { requestId: string };
    expect(quota.reservations[0]?.reservationId).toBe(okJson.requestId);
    expect(quota.outcomes[0]).toEqual({
      reservationId: okJson.requestId,
      outcome: "completed",
    });

    mode = "fail";
    const failRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${TOKEN_FULL}`,
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, cursor: null, limit: 5 },
        }),
      }),
      env,
    );
    expect(failRes.status).toBeGreaterThanOrEqual(500);
    const failText = await failRes.text();
    expect(failText).not.toContain(secret);
    const failJson = JSON.parse(failText) as { requestId: string };
    expect(quota.reservations[1]?.reservationId).toBe(failJson.requestId);
    expect(quota.outcomes[1]).toEqual({
      reservationId: failJson.requestId,
      outcome: "failed_upstream",
    });
  });

  it("rejects mismatched delegation raw-wire-byte hash before quota reservation", async () => {
    const quota = createSpyQuotaService();
    const pair = (await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const priv = (await crypto.subtle.exportKey(
      "jwk",
      pair.privateKey,
    )) as JsonWebKey;
    const pub = (await crypto.subtle.exportKey(
      "jwk",
      pair.publicKey,
    )) as JsonWebKey;
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildPrincipals(),
      quotaService: quota.service,
      logSink: () => {},
    });
    const path = "/v1/providers/greenhouse/execute";
    const body = JSON.stringify({
      operation: "search",
      input: { query: { text: "Engineer" }, cursor: null, limit: 5 },
    });
    const authorization = await signDelegation(
      {
        iss: "poros-mcp",
        aud: "poros-gateway",
        sub: "char-gh-only",
        kid: "char-k1",
        path,
        body: await delegationBodyHash(body + " "),
        scope: "poros:search",
        method: "POST",
        exp: FIXED_NOW().getTime() + 20_000,
      },
      priv,
    );
    const res = await app.fetch(
      new Request(`https://gateway.test${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization },
        body,
      }),
      {
        ...env,
        GATEWAY_DELEGATION_KEYS: JSON.stringify({ "char-k1": pub }),
        GATEWAY_DELEGATION_ISSUER: "poros-mcp",
        GATEWAY_DELEGATION_AUDIENCE: "poros-gateway",
      },
    );
    expect(res.status).toBe(401);
    expect(quota.reservations).toHaveLength(0);
  });
});
