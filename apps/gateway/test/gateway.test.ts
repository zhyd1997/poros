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
    expect(await health.json()).toEqual({ status: "ok", apiVersion: "v1" });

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
});
