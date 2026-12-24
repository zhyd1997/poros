import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

describe("Gateway secrets, upstream errors, and LLM policy (2)", () => {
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
