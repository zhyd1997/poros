import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import { FIXED_NOW } from "./gateway-helpers.js";

describe("Gateway rate limits and pre-auth abuse protection", () => {
  it("P1: enforces principal-specific rate-limit tiers, expensive limits, and fail-closed missing/failing bindings", async () => {
    const standardToken = "pgw_tier_standard_token_0123456789abc";
    const restrictedToken = "pgw_tier_restricted_token_0123456789a";
    const principals: PrincipalsConfig = {
      schemaVersion: 1,
      principals: [
        {
          id: "principal-standard",
          enabled: true,
          tokenSha256: await sha256Hex(standardToken),
          allowedProviders: ["exa", "greenhouse"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 100,
        },
        {
          id: "principal-restricted",
          enabled: true,
          tokenSha256: await sha256Hex(restrictedToken),
          allowedProviders: ["exa", "greenhouse"],
          allowedOperations: ["search"],
          rateLimitTier: "restricted",
          dailyQuotaUnits: 100,
        },
      ],
    };

    const standardKeys: string[] = [];
    const restrictedKeys: string[] = [];
    const expensiveKeys: string[] = [];
    let upstreamCalls = 0;

    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "exa-tier-key-1234" } },
      }),
      fetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ results: [], jobs: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      logSink: () => {},
    });

    const spyEnv = {
      ...env,
      RL_PREAUTH: {
        async limit() {
          return { success: true };
        },
      },
      RL_UNAUTHENTICATED: {
        async limit() {
          return { success: true };
        },
      },
      RL_PRINCIPAL_STANDARD: {
        async limit({ key }: { key: string }) {
          standardKeys.push(key);
          return { success: true };
        },
      },
      RL_PRINCIPAL_RESTRICTED: {
        async limit({ key }: { key: string }) {
          restrictedKeys.push(key);
          return { success: restrictedKeys.length <= 2 };
        },
      },
      RL_PRINCIPAL_EXPENSIVE: {
        async limit({ key }: { key: string }) {
          expensiveKeys.push(key);
          return { success: expensiveKeys.length <= 1 };
        },
      },
    } as unknown as CloudflareBindings;

    // Standard principal uses RL_PRINCIPAL_STANDARD on /v1/capabilities and /execute
    const stdCap = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + standardToken },
      }),
      spyEnv,
    );
    expect(stdCap.status).toBe(200);
    expect(standardKeys).toEqual(["principal:principal-standard"]);
    expect(restrictedKeys).toEqual([]);

    // Standard principal executing non-expensive greenhouse does NOT hit RL_PRINCIPAL_EXPENSIVE
    const stdGh = await app.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + standardToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: "Engineer" },
            options: { boards: ["acme"] },
          },
        }),
      }),
      spyEnv,
    );
    expect(stdGh.status).toBe(200);
    expect(expensiveKeys).toEqual([]);

    // Standard principal executing expensive exa hits RL_PRINCIPAL_EXPENSIVE (1st allowed, 2nd throttled)
    const exaReq = () =>
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + standardToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, limit: 5 },
        }),
      });
    expect((await app.fetch(exaReq(), spyEnv)).status).toBe(200);
    const exaBurst = await app.fetch(exaReq(), spyEnv);
    expect(exaBurst.status).toBe(429);
    expect(expensiveKeys).toEqual([
      "principal:principal-standard:exa",
      "principal:principal-standard:exa",
    ]);

    // Restricted principal uses RL_PRINCIPAL_RESTRICTED (never RL_PRINCIPAL_STANDARD) on both capabilities & execute
    const stdCountBefore = standardKeys.length;
    const resCap1 = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + restrictedToken },
      }),
      spyEnv,
    );
    expect(resCap1.status).toBe(200);
    const resExec2 = await app.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + restrictedToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, options: { boards: ["acme"] } },
        }),
      }),
      spyEnv,
    );
    expect(resExec2.status).toBe(200);
    // 3rd call hits restricted tier limit (2) across endpoints
    const resCap3 = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + restrictedToken },
      }),
      spyEnv,
    );
    expect(resCap3.status).toBe(429);
    expect(standardKeys.length).toBe(stdCountBefore);
    expect(restrictedKeys).toEqual([
      "principal:principal-restricted",
      "principal:principal-restricted",
      "principal:principal-restricted",
    ]);

    // Missing RL_PRINCIPAL_RESTRICTED binding fails closed with 500 INTERNAL_ERROR (never silently bypassed)
    const upstreamBeforeFailClosed = upstreamCalls;
    const missingBindingEnv = {
      ...spyEnv,
      RL_PRINCIPAL_RESTRICTED: undefined,
    } as unknown as CloudflareBindings;
    const missingRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + restrictedToken },
      }),
      missingBindingEnv,
    );
    expect(missingRes.status).toBe(500);
    expect(
      ((await missingRes.json()) as { error: { code: string } }).error.code,
    ).toBe("INTERNAL_ERROR");

    // Throwing rate-limit binding fails closed with 503 PROVIDER_UNAVAILABLE (retryable)
    const failingBindingEnv = {
      ...spyEnv,
      RL_PRINCIPAL_STANDARD: {
        async limit() {
          throw new Error("edge limiter error");
        },
      },
    } as unknown as CloudflareBindings;
    const failingRes = await app.fetch(exaReq(), failingBindingEnv);
    expect(failingRes.status).toBe(503);
    const failingBody = (await failingRes.json()) as {
      error: { code: string; retryable: boolean };
    };
    expect(failingBody.error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(failingBody.error.retryable).toBe(true);
    expect(upstreamCalls).toBe(upstreamBeforeFailClosed);
  });
});
