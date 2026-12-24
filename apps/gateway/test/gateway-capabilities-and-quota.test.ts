import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex, type PrincipalsConfig } from "../src/auth/principals.js";
import { FIXED_NOW } from "./gateway-helpers.js";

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
});
