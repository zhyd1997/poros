import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import { FIXED_NOW } from "./gateway-helpers.js";

describe("Gateway rate limits and pre-auth abuse protection (2)", () => {
  it("P1: enforces bounded pre-auth abuse protection, path-independent keys, header bounds, and untrusted header isolation", async () => {
    const validToken = "pgw_preauth_valid_token_0123456789abc";
    const principals: PrincipalsConfig = {
      schemaVersion: 1,
      principals: [
        {
          id: "valid-agent",
          enabled: true,
          tokenSha256: await sha256Hex(validToken),
          allowedProviders: ["greenhouse"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 100,
        },
      ],
    };

    const preauthKeys: string[] = [];
    const unauthKeys: string[] = [];
    const logs: string[] = [];
    let upstreamCalls = 0;

    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      fetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ jobs: [] }), { status: 200 });
      },
      logSink: (_lvl, line) => logs.push(line),
    });

    const unauthCounts = new Map<string, number>();
    const preauthCounts = new Map<string, number>();
    const makeEnv = (preauthCap = 100, unauthCap = 3) =>
      ({
        ...env,
        RL_PREAUTH: {
          async limit({ key }: { key: string }) {
            preauthKeys.push(key);
            const next = (preauthCounts.get(key) ?? 0) + 1;
            preauthCounts.set(key, next);
            return { success: next <= preauthCap };
          },
        },
        RL_UNAUTHENTICATED: {
          async limit({ key }: { key: string }) {
            unauthKeys.push(key);
            const next = (unauthCounts.get(key) ?? 0) + 1;
            unauthCounts.set(key, next);
            return { success: next <= unauthCap };
          },
        },
        RL_PRINCIPAL_STANDARD: {
          async limit() {
            return { success: true };
          },
        },
        RL_PRINCIPAL_RESTRICTED: {
          async limit() {
            return { success: true };
          },
        },
        RL_PRINCIPAL_EXPENSIVE: {
          async limit() {
            return { success: true };
          },
        },
      }) as unknown as CloudflareBindings;

    const testEnv = makeEnv(100, 3);

    // 1. Untrusted forwarding headers (X-Forwarded-For, X-Real-IP, Forwarded) are ignored;
    //    invalid auth attempts across DIFFERENT paths share ONE counter!
    const paths = [
      "/v1/providers/exa/execute",
      "/v1/providers/firecrawl/execute",
      "/v1/capabilities",
      "/v1/unknown/path",
    ];
    for (let i = 0; i < 4; i++) {
      const path = paths[i]!;
      const res = await app.fetch(
        new Request("https://gateway.test" + path, {
          method: path.endsWith("/execute") ? "POST" : "GET",
          headers: {
            "cf-connecting-ip": "203.0.113.10",
            "x-forwarded-for": `198.51.100.${i + 1}`,
            "x-real-ip": `192.0.2.${i + 1}`,
            forwarded: `for=192.0.2.${i + 10}`,
            ...(path.endsWith("/execute")
              ? { "Content-Type": "application/json" }
              : {}),
            Authorization: "Bearer pgw_wrong_token_0123456789abcdef",
          },
          ...(path.endsWith("/execute") ? { body: "{}" } : {}),
        }),
        testEnv,
      );
      if (i < 3) {
        expect(res.status).toBe(401);
      } else {
        // 4th attempt across a different path is throttled by the SAME counter!
        expect(res.status).toBe(429);
      }
    }
    expect(new Set(unauthKeys)).toEqual(new Set(["unauth:ip:203.0.113.10"]));
    expect(new Set(preauthKeys)).toEqual(new Set(["preauth:ip:203.0.113.10"]));

    // 2. Valid authenticated requests from same IP do NOT consume RL_UNAUTHENTICATED
    const unauthBeforeValid = unauthKeys.length;
    const validRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: {
          "cf-connecting-ip": "203.0.113.10",
          Authorization: "Bearer " + validToken,
        },
      }),
      testEnv,
    );
    expect(validRes.status).toBe(200);
    expect(unauthKeys.length).toBe(unauthBeforeValid);

    // 3. Missing cf-connecting-ip falls back to shared "unknown-caller" bucket (never uses X-Forwarded-For or path)
    unauthKeys.length = 0;
    const noMetaRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: {
          "x-forwarded-for": "10.0.0.1",
          Authorization: "Basic dXNlcjpwYXNz",
        },
      }),
      testEnv,
    );
    expect(noMetaRes.status).toBe(401);
    expect(unauthKeys).toEqual(["unauth:unknown-caller"]);

    // 4. Oversized Authorization header is rejected early without loading principals or logging raw value
    const hugeSecret = "pgw_" + "X".repeat(900);
    const brokenPolicyApp = createGatewayApp({
      now: FIXED_NOW,
      // No principalsConfig and no GATEWAY_PRINCIPALS_JSON -> if auth reached policy load, it would return 500!
      logSink: (_lvl, line) => logs.push(line),
    });
    const hugeHeaderRes = await brokenPolicyApp.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: {
          "cf-connecting-ip": "203.0.113.99",
          Authorization: "Bearer " + hugeSecret,
        },
      }),
      makeEnv(100, 10),
    );
    expect(hugeHeaderRes.status).toBe(401);
    for (const line of logs) {
      expect(line).not.toContain(hugeSecret);
      expect(line).not.toContain("pgw_wrong_token");
    }

    // 5. Requests rejected by RL_PREAUTH never reach authentication (would otherwise return 500 on missing policy) or upstream
    const preauthBlockedRes = await brokenPolicyApp.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "203.0.113.77",
          Authorization: "Bearer " + validToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, options: { boards: ["acme"] } },
        }),
      }),
      makeEnv(0, 0),
    );
    expect(preauthBlockedRes.status).toBe(429);
    expect(upstreamCalls).toBe(0);

    // 6. Lightweight GET /health succeeds even when RL_PREAUTH and RL_UNAUTHENTICATED reject everything
    const healthRes = await brokenPolicyApp.fetch(
      new Request("https://gateway.test/health"),
      makeEnv(0, 0),
    );
    expect(healthRes.status).toBe(200);
  });
});
