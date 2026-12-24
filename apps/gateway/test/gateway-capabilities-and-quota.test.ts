import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

describe("Gateway capabilities, quota, and request hardening", () => {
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
