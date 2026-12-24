import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

describe("Gateway capabilities, quota, and request hardening (3)", () => {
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
