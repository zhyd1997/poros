import {
  delegationBodyHash,
  signDelegation,
} from "@workspace/gateway-contracts";
import { adminSecretsStore } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";

const ACTIVE_TOKEN = "pgw_active_agent_token_0123456789abcdef";
const RESTRICTED_TOKEN = "pgw_restricted_token_0123456789abcdef";
const REVOKED_TOKEN = "pgw_revoked_agent_token_0123456789abc";
const EXPIRED_TOKEN = "pgw_expired_agent_token_0123456789abc";
const DISABLED_TOKEN = "pgw_disabled_agent_token_0123456789ab";
const FIXED_NOW = () => new Date("2026-12-06T12:00:00Z");

async function buildTestPrincipals(): Promise<PrincipalsConfig> {
  return {
    schemaVersion: 1,
    principals: [
      {
        id: "agent-full",
        enabled: true,
        tokenSha256: await sha256Hex(ACTIVE_TOKEN),
        allowedProviders: [
          "exa",
          "greenhouse",
          "jobspipe",
          "serpapi",
          "hiringcafe",
          "mock",
          "openai-compatible",
        ],
        allowedOperations: ["search", "expand"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 100,
      },
      {
        id: "agent-greenhouse-only",
        enabled: true,
        tokenSha256: await sha256Hex(RESTRICTED_TOKEN),
        allowedProviders: ["greenhouse"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
      {
        id: "agent-revoked",
        enabled: true,
        tokenSha256: await sha256Hex(REVOKED_TOKEN),
        revokedAt: "2026-12-01T00:00:00Z",
        allowedProviders: ["exa"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
      {
        id: "agent-expired",
        enabled: true,
        tokenSha256: await sha256Hex(EXPIRED_TOKEN),
        expiresAt: "2026-12-05T00:00:00Z",
        allowedProviders: ["exa"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
      {
        id: "agent-disabled",
        enabled: false,
        tokenSha256: await sha256Hex(DISABLED_TOKEN),
        allowedProviders: ["exa"],
        allowedOperations: ["search"],
        rateLimitTier: "standard",
        dailyQuotaUnits: 50,
      },
    ],
  };
}

describe("Poros Trusted Provider Gateway Worker", () => {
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
      appVersion: "0.4.0",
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

  it("resolves Secrets Store bindings on demand, supports secret rotation, redacts echoed secrets, and never logs queries or keys", async () => {
    using exaSecretAdmin = adminSecretsStore(env.SECRET_EXA_API_KEY);
    const initialSecret = "exa_live_placeholder_v1_secret";
    const rotatedSecret = "exa_live_placeholder_v2_secret";
    const secretId = await exaSecretAdmin.create(initialSecret);

    const seenKeys: string[] = [];
    const logs: string[] = [];
    const sensitiveQuery = "Private Candidate PII React Engineer";

    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async (url, init) => {
        expect(String(url)).toBe("https://api.exa.ai/search");
        const headers = new Headers(init?.headers);
        const key = headers.get("x-api-key") ?? "";
        seenKeys.push(key);
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Senior React Engineer",
                url: "https://boards.greenhouse.io/acme/jobs/101",
                text:
                  "Remote TypeScript React role. Long suffix: " +
                  "x".repeat(2200) +
                  " HiddenSkillWebGPU",
              },
              {
                title: "Leaked " + key,
                url: "https://boards.greenhouse.io/acme/jobs/102",
                text: "Contains secret " + key,
              },
            ],
            costDollars: { total: 0.005 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      logSink: (_level, line) => logs.push(line),
    });

    // First call uses initialSecret from local Secrets Store
    const res1 = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: sensitiveQuery, filters: {} },
            limit: 10,
            unit: { id: "u-ats", group: "ats" },
            options: { scopeStrategy: "per-scope", scopes: ["ats"] },
          },
        }),
      }),
      env,
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      provider: string;
      data: {
        opportunities: { title: string }[];
        searchableContents?: Record<string, string>;
        errors: { code: string }[];
      };
      metadata: { quotaUnits: number };
    };
    expect(body1.provider).toBe("exa");
    expect(body1.metadata.quotaUnits).toBe(1);
    // The leaking opportunity was dropped; clean opportunity retained with searchableContents
    expect(body1.data.opportunities).toHaveLength(1);
    expect(body1.data.opportunities[0]?.title).toBe("Senior React Engineer");
    expect(body1.data.searchableContents?.["0"]).toContain("HiddenSkillWebGPU");
    expect(JSON.stringify(body1)).not.toContain(initialSecret);
    expect(JSON.stringify(body1)).not.toContain(ACTIVE_TOKEN);

    // Rotate secret in Secrets Store -> next call immediately picks up rotatedSecret
    await exaSecretAdmin.update(rotatedSecret, secretId);
    const res2 = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: sensitiveQuery, filters: {} }, limit: 10 },
        }),
      }),
      env,
    );
    expect(res2.status).toBe(200);
    expect(seenKeys).toEqual([initialSecret, rotatedSecret]);

    // Verify structured logs contain zero secrets and zero search query text
    expect(logs.length).toBeGreaterThanOrEqual(2);
    for (const line of logs) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(parsed.requestId).toBeTruthy();
      expect(parsed.principalId).toBe("agent-full");
      expect(line).not.toContain(initialSecret);
      expect(line).not.toContain(rotatedSecret);
      expect(line).not.toContain(ACTIVE_TOKEN);
      expect(line).not.toContain(sensitiveQuery);
    }

    // Missing secret fails safely without leaking binding names
    await exaSecretAdmin.delete(secretId);
    const resMissing = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(resMissing.status).toBe(503);
    const missingText = await resMissing.text();
    expect(missingText).not.toContain("SECRET_EXA_API_KEY");
    expect(missingText).not.toContain("POROS_EXA_API_KEY");
  });

  it("rejects upstream redirects, maps upstream 401/timeout errors, and enforces LLM model allowlists and edge rate limits", async () => {
    const principals = await buildTestPrincipals();

    // Upstream 302 redirect -> rejected without following redirect
    const redirectApp = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      credentialResolver: createStaticCredentialResolver({
        serpapi: {
          kind: "api-key",
          values: { SERPAPI_API_KEY: "serp_secret_9999" },
        },
      }),
      fetch: async (_url, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.invalid/capture" },
        });
      },
      logSink: () => {},
    });
    const redirectRes = await redirectApp.fetch(
      new Request("https://gateway.test/v1/providers/serpapi/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(redirectRes.status).toBe(502);
    const redirectText = await redirectRes.text();
    expect(redirectText).not.toContain("serp_secret_9999");

    // Upstream 401 -> 502 PROVIDER_AUTH_FAILED
    const authFailApp = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { EXA_API_KEY: "bad-key-1234" } },
      }),
      fetch: async () => new Response("Unauthorized", { status: 401 }),
      logSink: () => {},
    });
    const authFailRes = await authFailApp.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Engineer" }, limit: 5 },
        }),
      }),
      env,
    );
    expect(authFailRes.status).toBe(502);
    const authFailBody = (await authFailRes.json()) as {
      error: { code: string };
    };
    expect(authFailBody.error.code).toBe("PROVIDER_AUTH_FAILED");

    // LLM model allowlist enforcement (only gpt-4o-mini permitted)
    let llmCalls = 0;
    const llmApp = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      runtimeConfig: {
        envName: "test",
        enableMockProvider: false,
        maxTimeoutMs: 5000,
        defaultProviderDailyQuota: 1000,
        providerDailyQuotas: {},
        operationQuotaUnits: { search: 1, expand: 2 },
        llmPolicy: {
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          allowedModels: ["gpt-4o-mini"],
          maxTokens: 200,
          maxQueries: 2,
        },
      },
      credentialResolver: createStaticCredentialResolver({
        "openai-compatible": {
          kind: "api-key",
          values: { OPENAI_API_KEY: "sk-llm-placeholder-1234" },
        },
      }),
      fetch: async () => {
        llmCalls++;
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ queries: ["UI Engineer"] }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      logSink: () => {},
    });

    const disallowedModelRes = await llmApp.fetch(
      new Request(
        "https://gateway.test/v1/providers/openai-compatible/execute",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + ACTIVE_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "expand",
            input: { query: "Frontend Engineer", model: "gpt-4-unlisted" },
          }),
        },
      ),
      env,
    );
    expect(disallowedModelRes.status).toBe(400);
    expect(llmCalls).toBe(0);

    const allowedModelRes = await llmApp.fetch(
      new Request(
        "https://gateway.test/v1/providers/openai-compatible/execute",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer " + ACTIVE_TOKEN,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "expand",
            input: { query: "Frontend Engineer", model: "gpt-4o-mini" },
          }),
        },
      ),
      env,
    );
    expect(allowedModelRes.status).toBe(200);
    const expandedBody = (await allowedModelRes.json()) as {
      data: { queries: string[] };
      metadata: { quotaUnits: number };
    };
    expect(expandedBody.data.queries).toEqual(["UI Engineer"]);
    expect(expandedBody.metadata.quotaUnits).toBe(2);

    // Edge rate limiting returns 429 RATE_LIMIT_EXCEEDED + Retry-After
    const throttledEnv = {
      ...env,
      RL_PRINCIPAL_STANDARD: {
        async limit() {
          return { success: false };
        },
      },
    } as unknown as CloudflareBindings;
    const rlRes = await llmApp.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + ACTIVE_TOKEN },
      }),
      throttledEnv,
    );
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get("retry-after")).toBe("60");
    const rlBody = (await rlRes.json()) as { error: { code: string } };
    expect(rlBody.error.code).toBe("RATE_LIMIT_EXCEEDED");

    // Blocked provider (hiringcafe) and mock disabled by default return 503
    for (const unavailableProvider of ["hiringcafe", "mock"]) {
      const res = await llmApp.fetch(
        new Request(
          `https://gateway.test/v1/providers/${unavailableProvider}/execute`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + ACTIVE_TOKEN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              operation: "search",
              input: { query: { text: "React" }, limit: 5 },
            }),
          },
        ),
        env,
      );
      expect(res.status).toBe(503);
    }
  });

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

  it("P1: ensures /v1/capabilities strictly reflects actual authorization without advertising unauthorized operations", async () => {
    const searchOnlyToken = "pgw_cap_search_only_0123456789abcdef";
    const expandOnlyToken = "pgw_cap_expand_only_0123456789abcdef";
    const fullToken = "pgw_cap_full_both_0123456789abcdefgh";
    const principals: PrincipalsConfig = {
      schemaVersion: 1,
      principals: [
        {
          id: "search-only",
          enabled: true,
          tokenSha256: await sha256Hex(searchOnlyToken),
          // Explicitly lists openai-compatible even though principal can only 'search'!
          allowedProviders: ["exa", "mock", "hiringcafe", "openai-compatible"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 50,
        },
        {
          id: "expand-only",
          enabled: true,
          tokenSha256: await sha256Hex(expandOnlyToken),
          // Explicitly lists exa even though principal can only 'expand'!
          allowedProviders: ["exa", "openai-compatible"],
          allowedOperations: ["expand"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 50,
        },
        {
          id: "both-ops",
          enabled: true,
          tokenSha256: await sha256Hex(fullToken),
          allowedProviders: ["exa", "openai-compatible"],
          allowedOperations: ["search", "expand"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 50,
        },
      ],
    };

    let liveFetchCount = 0;
    const enabledLlmConfig = {
      envName: "test" as const,
      enableMockProvider: false,
      maxTimeoutMs: 5000,
      defaultProviderDailyQuota: 1000,
      providerDailyQuotas: {},
      operationQuotaUnits: { search: 1, expand: 2 },
      llmPolicy: {
        enabled: true,
        baseUrl: "https://api.openai.com/v1",
        allowedModels: ["gpt-4o-mini"],
        maxTokens: 200,
        maxQueries: 2,
      },
    };

    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      runtimeConfig: enabledLlmConfig,
      fetch: async () => {
        liveFetchCount++;
        return new Response("{}", { status: 200 });
      },
      logSink: () => {},
    });

    // Search-only principal must NOT see openai-compatible at all (zero permitted ops)
    const searchRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + searchOnlyToken },
      }),
      env,
    );
    expect(searchRes.status).toBe(200);
    const searchCaps = (await searchRes.json()) as {
      providers: {
        id: string;
        operations: string[];
        available: boolean;
        quotaUnits: Record<string, number>;
        allowedModels?: string[];
      }[];
    };
    expect(searchCaps.providers.map((p) => p.id)).toEqual([
      "exa",
      "mock",
      "hiringcafe",
    ]);
    for (const p of searchCaps.providers) {
      expect(p.operations).toEqual(["search"]);
      expect(p.quotaUnits).toEqual({ search: 1 });
      expect(p.allowedModels).toBeUndefined();
    }
    expect(searchCaps.providers.find((p) => p.id === "mock")?.available).toBe(
      false,
    );
    expect(
      searchCaps.providers.find((p) => p.id === "hiringcafe")?.available,
    ).toBe(false);

    // Expansion-only principal must ONLY see openai-compatible (never exa)
    const expandRes = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + expandOnlyToken },
      }),
      env,
    );
    expect(expandRes.status).toBe(200);
    const expandCaps = (await expandRes.json()) as {
      providers: {
        id: string;
        operations: string[];
        available: boolean;
        quotaUnits: Record<string, number>;
        allowedModels?: string[];
      }[];
    };
    expect(expandCaps.providers).toHaveLength(1);
    expect(expandCaps.providers[0]?.id).toBe("openai-compatible");
    expect(expandCaps.providers[0]?.operations).toEqual(["expand"]);
    expect(expandCaps.providers[0]?.quotaUnits).toEqual({ expand: 2 });
    expect(expandCaps.providers[0]?.allowedModels).toEqual(["gpt-4o-mini"]);
    expect(expandCaps.providers[0]?.available).toBe(true);

    // Disabled LLM expansion: expand-only principal sees available: false and no allowedModels
    const disabledLlmApp = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: principals,
      runtimeConfig: { ...enabledLlmConfig, llmPolicy: null },
      logSink: () => {},
    });
    const disabledExpandRes = await disabledLlmApp.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + expandOnlyToken },
      }),
      env,
    );
    expect(disabledExpandRes.status).toBe(200);
    const disabledCaps = (await disabledExpandRes.json()) as {
      providers: { id: string; available: boolean; allowedModels?: string[] }[];
    };
    expect(disabledCaps.providers[0]?.id).toBe("openai-compatible");
    expect(disabledCaps.providers[0]?.available).toBe(false);
    expect(disabledCaps.providers[0]?.allowedModels).toBeUndefined();

    // Unit check: multi-operation provider intersects cleanly with allowedOperations
    const { toPublicCapability } = await import("../src/providers/registry.js");
    const multiEntry = {
      id: "multi-test",
      category: "web-search" as const,
      operations: ["search", "expand"] as const,
      available: true,
      expensive: false,
    };
    expect(
      toPublicCapability(multiEntry, enabledLlmConfig, ["search"])?.operations,
    ).toEqual(["search"]);
    expect(
      toPublicCapability(multiEntry, enabledLlmConfig, ["search"])?.quotaUnits,
    ).toEqual({ search: 1 });
    expect(
      toPublicCapability(multiEntry, enabledLlmConfig, ["expand"])?.operations,
    ).toEqual(["expand"]);
    expect(toPublicCapability(multiEntry, enabledLlmConfig, [])).toBeNull();

    // Zero live provider fetches performed for capability discovery
    expect(liveFetchCount).toBe(0);
  });

  it("P1/P2: rejects duplicate token digests, enforces exact expiry/revocation boundaries, and validates cursors/units before quota", async () => {
    const { parsePrincipalsConfig, verifyBearerToken } =
      await import("../src/auth/principals.js");

    const dupToken = "pgw_duplicate_digest_token_0123456789";
    const dupDigest = await sha256Hex(dupToken);

    // Duplicate tokenSha256 across different principal IDs must be rejected
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify({
          schemaVersion: 1,
          principals: [
            {
              id: "p1",
              enabled: true,
              tokenSha256: dupDigest,
              allowedProviders: ["mock"],
              allowedOperations: ["search"],
              rateLimitTier: "restricted",
              dailyQuotaUnits: 10,
            },
            {
              id: "p2",
              enabled: true,
              tokenSha256: dupDigest,
              allowedProviders: ["exa"],
              allowedOperations: ["search", "expand"],
              rateLimitTier: "standard",
              dailyQuotaUnits: 1000,
            },
          ],
        }),
      ),
    ).toThrow(/policy validation/i);

    // Duplicate principal ID must be rejected
    const otherDigest = await sha256Hex("pgw_other_unique_token_0123456789abc");
    expect(() =>
      parsePrincipalsConfig(
        JSON.stringify({
          schemaVersion: 1,
          principals: [
            {
              id: "same-id",
              enabled: true,
              tokenSha256: dupDigest,
              allowedProviders: ["mock"],
              allowedOperations: ["search"],
              rateLimitTier: "standard",
              dailyQuotaUnits: 10,
            },
            {
              id: "same-id",
              enabled: true,
              tokenSha256: otherDigest,
              allowedProviders: ["mock"],
              allowedOperations: ["search"],
              rateLimitTier: "standard",
              dailyQuotaUnits: 10,
            },
          ],
        }),
      ),
    ).toThrow(/policy validation/i);

    // Exact expiry and revocation boundary tests (1ms before vs exact timestamp)
    const boundaryToken = "pgw_boundary_token_0123456789abcdefgh";
    const rotatedToken = "pgw_rotated_new_token_0123456789abcde";
    const boundaryConfig: PrincipalsConfig = {
      schemaVersion: 1,
      principals: [
        {
          id: "expiring-principal",
          enabled: true,
          tokenSha256: await sha256Hex(boundaryToken),
          expiresAt: "2026-12-06T12:00:00.000Z",
          allowedProviders: ["exa"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 10,
        },
        {
          id: "revoking-principal",
          enabled: true,
          tokenSha256: await sha256Hex(rotatedToken),
          revokedAt: "2026-12-06T12:00:00.000Z",
          allowedProviders: ["exa"],
          allowedOperations: ["search"],
          rateLimitTier: "standard",
          dailyQuotaUnits: 10,
        },
      ],
    };

    const oneMsBefore = new Date("2026-12-06T11:59:59.999Z");
    const exactBoundary = new Date("2026-12-06T12:00:00.000Z");

    expect(
      (
        await verifyBearerToken(
          "Bearer " + boundaryToken,
          boundaryConfig,
          oneMsBefore,
        )
      ).ok,
    ).toBe(true);
    const expiredAtBoundary = await verifyBearerToken(
      "Bearer " + boundaryToken,
      boundaryConfig,
      exactBoundary,
    );
    expect(expiredAtBoundary.ok).toBe(false);
    if (!expiredAtBoundary.ok) expect(expiredAtBoundary.reason).toBe("expired");

    expect(
      (
        await verifyBearerToken(
          "Bearer " + rotatedToken,
          boundaryConfig,
          oneMsBefore,
        )
      ).ok,
    ).toBe(true);
    const revokedAtBoundary = await verifyBearerToken(
      "Bearer " + rotatedToken,
      boundaryConfig,
      exactBoundary,
    );
    expect(revokedAtBoundary.ok).toBe(false);
    if (!revokedAtBoundary.ok) expect(revokedAtBoundary.reason).toBe("revoked");

    // Invalid cursors, invalid execution unit scopes, and oversized option arrays are rejected BEFORE quota reservation
    let quotaCalls = 0;
    let secretCalls = 0;
    const validationApp = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      credentialResolver: {
        async resolve() {
          secretCalls++;
          return { kind: "api-key", values: { EXA_API_KEY: "unused-1234" } };
        },
      },
      quotaService: {
        async reserve() {
          quotaCalls++;
          throw new Error("Quota should not be called on invalid input");
        },
        async markOutcome() {},
      },
      logSink: () => {},
    });

    const invalidInputs = [
      // Cursor on non-paginated Exa
      {
        provider: "exa",
        body: {
          operation: "search",
          input: { query: { text: "React" }, cursor: "not-allowed" },
        },
      },
      // Unit scope outside configured scopes
      {
        provider: "exa",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            unit: { id: "u0", group: "web" },
            options: { scopeStrategy: "per-scope", scopes: ["ats"] },
          },
        },
      },
      // Unit group on non-scoped provider
      {
        provider: "jobspipe",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            unit: { id: "u0", group: "ats" },
          },
        },
      },
      // Invalid Greenhouse board cursor
      {
        provider: "greenhouse",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            cursor: "otherboard:12",
            options: { boards: ["acme"] },
          },
        },
      },
      // Too many sources on jobspipe
      {
        provider: "jobspipe",
        body: {
          operation: "search",
          input: {
            query: { text: "React" },
            options: {
              sources: Array.from({ length: 21 }, (_, i) => `src${i}`),
            },
          },
        },
      },
    ];

    for (const testCase of invalidInputs) {
      const res = await validationApp.fetch(
        new Request(
          `https://gateway.test/v1/providers/${testCase.provider}/execute`,
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + ACTIVE_TOKEN,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(testCase.body),
          },
        ),
        env,
      );
      expect(res.status).toBe(400);
    }
    expect(secretCalls).toBe(0);
    expect(quotaCalls).toBe(0);
  });

  it("P1: enforces strict application/json Content-Type, blocks nested/prototype options, and hardens expand errors & secret redaction", async () => {
    const llmSecret = "sk-expand-secret-must-never-leak-9999";
    let upstreamMode:
      | "secret-echo"
      | "rate-limit"
      | "credit-exhausted"
      | "unauthorized"
      | "invalid-json" = "secret-echo";

    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      runtimeConfig: {
        envName: "test",
        enableMockProvider: false,
        maxTimeoutMs: 5000,
        defaultProviderDailyQuota: 1000,
        providerDailyQuotas: {},
        operationQuotaUnits: { search: 1, expand: 2 },
        llmPolicy: {
          enabled: true,
          baseUrl: "https://api.openai.com/v1",
          allowedModels: ["gpt-4o-mini"],
          maxTokens: 200,
          maxQueries: 2,
        },
      },
      credentialResolver: {
        async resolve() {
          return {
            kind: "api-key",
            values: { OPENAI_API_KEY: llmSecret },
          };
        },
      },
      fetch: async () => {
        if (upstreamMode === "rate-limit") {
          return new Response("Too Many Requests", {
            status: 429,
            headers: { "Retry-After": "3" },
          });
        }
        if (upstreamMode === "credit-exhausted") {
          return new Response("Payment Required", { status: 402 });
        }
        if (upstreamMode === "unauthorized") {
          return new Response("Unauthorized", { status: 401 });
        }
        if (upstreamMode === "invalid-json") {
          return new Response("not-json", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    queries: [
                      `Frontend Engineer ${llmSecret}`,
                      "Staff UI Engineer",
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      logSink: () => {},
    });

    // 1. Strict media-type check rejects spoofed substring Content-Type
    const spoofedCtRes = await app.fetch(
      new Request("https://gateway.test/v1/providers/exa/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "text/plain; note=application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "React" } },
        }),
      }),
      env,
    );
    expect(spoofedCtRes.status).toBe(400);
    const spoofedCtBody = (await spoofedCtRes.json()) as {
      error: { code: string; message: string };
    };
    expect(spoofedCtBody.error.code).toBe("INVALID_REQUEST");
    expect(spoofedCtBody.error.message).toMatch(/content-type/i);

    // 2. Nested forbidden option key & prototype-pollution key are rejected with 400
    for (const rawBody of [
      JSON.stringify({
        operation: "search",
        input: {
          query: { text: "React" },
          options: { nested: { apiKey: "forbidden" } },
        },
      }),
      '{"operation":"search","input":{"query":{"text":"React"},"options":{"__proto__":{"polluted":true}}}}',
    ]) {
      const res = await app.fetch(
        new Request("https://gateway.test/v1/providers/exa/execute", {
          method: "POST",
          headers: {
            Authorization: "Bearer " + ACTIVE_TOKEN,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: rawBody,
        }),
        env,
      );
      expect(res.status).toBe(400);
    }

    const runExpand = () =>
      app.fetch(
        new Request(
          "https://gateway.test/v1/providers/openai-compatible/execute",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + ACTIVE_TOKEN,
              "Content-Type": "application/json; charset=utf-8",
            },
            body: JSON.stringify({
              operation: "expand",
              input: {
                query: "Frontend Engineer",
                model: "gpt-4o-mini",
              },
            }),
          },
        ),
        env,
      );

    // 3. Upstream secret echo in expand output is rejected with 502 UPSTREAM_INVALID_RESPONSE and never returned
    upstreamMode = "secret-echo";
    const leakRes = await runExpand();
    expect(leakRes.status).toBe(502);
    const leakText = await leakRes.text();
    expect(leakText).not.toContain(llmSecret);
    const leakBody = JSON.parse(leakText) as {
      error: { code: string; retryable: boolean };
    };
    expect(leakBody.error.code).toBe("UPSTREAM_INVALID_RESPONSE");
    expect(leakBody.error.retryable).toBe(false);

    // 4. Structured expand upstream error mappings
    upstreamMode = "rate-limit";
    const rlRes = await runExpand();
    expect(rlRes.status).toBe(502);
    const rlBody = (await rlRes.json()) as {
      error: {
        code: string;
        retryable: boolean;
        retryAfterMs?: number;
        source?: string;
        usage?: { upstreamDispatched: boolean; requests?: number };
      };
    };
    expect(rlBody.error.code).toBe("UPSTREAM_RATE_LIMITED");
    expect(rlBody.error.retryable).toBe(true);
    expect(rlBody.error.retryAfterMs).toBe(3000);
    expect(rlBody.error.source).toBe("upstream");
    expect(rlBody.error.usage?.upstreamDispatched).toBe(true);

    upstreamMode = "credit-exhausted";
    const creditRes = await runExpand();
    expect(creditRes.status).toBe(502);
    const creditBody = (await creditRes.json()) as {
      error: { code: string; retryable: boolean; source?: string };
    };
    expect(creditBody.error.code).toBe("UPSTREAM_CREDIT_EXHAUSTED");
    expect(creditBody.error.retryable).toBe(false);
    expect(creditBody.error.source).toBe("upstream");

    upstreamMode = "unauthorized";
    const authRes = await runExpand();
    expect(authRes.status).toBe(502);
    const authBody = (await authRes.json()) as {
      error: { code: string; retryable: boolean; source?: string };
    };
    expect(authBody.error.code).toBe("PROVIDER_AUTH_FAILED");
    expect(authBody.error.retryable).toBe(false);
    expect(authBody.error.source).toBe("upstream");

    upstreamMode = "invalid-json";
    const badJsonRes = await runExpand();
    expect(badJsonRes.status).toBe(502);
    const badJsonBody = (await badJsonRes.json()) as {
      error: { code: string; retryable: boolean; source?: string };
    };
    expect(badJsonBody.error.code).toBe("UPSTREAM_INVALID_RESPONSE");
    expect(badJsonBody.error.retryable).toBe(false);
    expect(badJsonBody.error.source).toBe("upstream");
  });
});
