import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import { QuotaUnavailableError } from "../src/quota/service.js";

describe("QuotaCoordinator SQLite Durable Object (2)", () => {
  it("reserves conservative quota units for cost-amplifying Exa deep and Firecrawl markdown options", async () => {
    const token = "pgw_cost_units_token_0123456789abcdef";
    const tokenSha256 = await sha256Hex(token);
    const fixedNow = () => new Date("2026-12-06T16:00:00Z");
    const app = createGatewayApp({
      now: fixedNow,
      principalsConfig: {
        schemaVersion: 1,
        principals: [
          {
            id: "agent-cost-audit",
            enabled: true,
            tokenSha256,
            allowedProviders: ["exa", "firecrawl"],
            allowedOperations: ["search"],
            rateLimitTier: "standard",
            dailyQuotaUnits: 5,
          },
        ],
      },
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "exa-test-key-1234" } },
        firecrawl: {
          kind: "api-key",
          values: { FIRECRAWL_API_KEY: "fc-test-key-1234" },
        },
      }),
      fetch: async (url) => {
        if (String(url).includes("exa.ai")) {
          return new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({ success: true, data: { web: [] } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      logSink: () => {},
    });

    // Exa deep search reserves 3 units (3x base search unit)
    const exaDeepRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: "TypeScript" },
            limit: 10,
            options: { searchType: "deep" },
          },
        }),
      }),
      env,
    );
    expect(exaDeepRes.status).toBe(200);
    const exaBody = (await exaDeepRes.json()) as {
      metadata: { quotaUnits: number };
    };
    expect(exaBody.metadata.quotaUnits).toBe(3);

    // Firecrawl markdown with limit 20 reserves 1 + ceil(20/10) = 3 units -> exceeds remaining 2 units -> 429 QUOTA_EXCEEDED
    const fcMdRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/firecrawl/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: "TypeScript" },
            limit: 20,
            options: { contentMode: "markdown" },
          },
        }),
      }),
      env,
    );
    expect(fcMdRes.status).toBe(429);
    const fcBody = (await fcMdRes.json()) as { error: { code: string } };
    expect(fcBody.error.code).toBe("QUOTA_EXCEEDED");
  });

  it("fails closed without dispatching upstream when QuotaService is unavailable and does not refund failed attempts", async () => {
    const token = "pgw_quota_failclosed_token_123456";
    const tokenSha256 = await sha256Hex(token);
    let upstreamCalls = 0;

    const failClosedApp = createGatewayApp({
      principalsConfig: {
        schemaVersion: 1,
        principals: [
          {
            id: "agent-fc",
            enabled: true,
            tokenSha256,
            allowedProviders: ["exa"],
            allowedOperations: ["search"],
            rateLimitTier: "standard",
            dailyQuotaUnits: 10,
          },
        ],
      },
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "fake-exa-key-1234" } },
      }),
      quotaService: {
        async reserve() {
          throw new QuotaUnavailableError();
        },
        async markOutcome() {},
      },
      fetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ results: [] }), { status: 200 });
      },
      logSink: () => {},
    });

    const failClosedRes = await failClosedApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(failClosedRes.status).toBe(503);
    const body = (await failClosedRes.json()) as { error: { code: string } };
    expect(body.error.code).toBe("PROVIDER_UNAVAILABLE");
    expect(upstreamCalls).toBe(0);

    // Uncertain upstream failure (HTTP 503) still consumes quota and is NOT refunded.
    const fixedNow = () => new Date("2026-12-06T15:00:00Z");
    const noRefundApp = createGatewayApp({
      now: fixedNow,
      principalsConfig: {
        schemaVersion: 1,
        principals: [
          {
            id: "agent-norefund",
            enabled: true,
            tokenSha256,
            allowedProviders: ["exa"],
            allowedOperations: ["search"],
            rateLimitTier: "standard",
            dailyQuotaUnits: 1,
          },
        ],
      },
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "fake-exa-key-1234" } },
      }),
      fetch: async () => new Response("upstream crash", { status: 503 }),
      logSink: () => {},
    });

    const firstAttempt = await noRefundApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(firstAttempt.status).toBe(503);

    const secondAttempt = await noRefundApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(secondAttempt.status).toBe(429);
    const secondBody = (await secondAttempt.json()) as {
      error: { code: string };
    };
    expect(secondBody.error.code).toBe("QUOTA_EXCEEDED");
    expect(secondAttempt.headers.get("retry-after")).toBeTruthy();
  });
});
