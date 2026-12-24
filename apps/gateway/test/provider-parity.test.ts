import { describe, expect, it } from "vitest";
import { loadGatewayRuntimeConfig } from "../src/config.js";
import { listGatewayProviders } from "../src/providers/registry.js";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createGatewayQueryExpander,
  createGatewaySearchProvider,
} from "@workspace/gateway-client";
import { createOpenAICompatibleQueryExpander } from "@workspace/llm";
import {
  createParityUpstreamFetch,
  parityProviderSpecs,
} from "./fixtures/provider-parity-upstream.js";
import {
  FIXED_TIME,
  DIRECT_ENV,
  createInstantClock,
  normalizeResultForParity,
  createTestGatewayClient,
} from "./provider-parity-helpers.js";

describe("Direct/Gateway parity across built-in providers", () => {
  it("keeps The Jobs API in direct mode only", () => {
    const providers = listGatewayProviders(loadGatewayRuntimeConfig({}));
    expect(providers.map((p) => p.id)).not.toContain("thejobsapi");
  });

  it("achieves Direct/Gateway parity across shared built-in providers and OpenAI-compatible expansion", async () => {
    const upstreamFetch = createParityUpstreamFetch();
    const deps = {
      fetch: upstreamFetch,
      now: () => FIXED_TIME,
      resolveCredential: (name: string) => DIRECT_ENV[name],
    };
    const gwClient = await createTestGatewayClient({ upstreamFetch });

    for (const spec of parityProviderSpecs(deps)) {
      const directAdapter = spec.direct();
      const directReg = new ProviderRegistry();
      directReg.register(directAdapter);
      const directEngine = new SearchEngine(directReg, createInstantClock());

      const gwReg = new ProviderRegistry();
      gwReg.register(
        createGatewaySearchProvider({
          id: spec.id,
          capabilities: directAdapter.capabilities,
          ...(spec.options ? { options: spec.options } : {}),
          ...(directAdapter.planExecution
            ? { planExecution: directAdapter.planExecution }
            : {}),
          client: gwClient,
        }),
      );
      const gwEngine = new SearchEngine(gwReg, createInstantClock());

      const query = spec.id === "mock" ? "Frontend" : "TypeScript";
      const directResult = await directEngine.search(
        { query },
        { providers: [spec.id], policy: { retries: 0, requestBudget: 4 } },
      );
      const gwResult = await gwEngine.search(
        { query },
        { providers: [spec.id], policy: { retries: 0, requestBudget: 4 } },
      );

      expect(normalizeResultForParity(gwResult)).toEqual(
        normalizeResultForParity(directResult),
      );
      expect(gwResult.opportunities.length).toBeGreaterThanOrEqual(1);
    }

    const sandboxRes = await gwClient.executeSearch("jobspipe", {
      operation: "search",
      input: {
        query: { text: "Sandbox", filters: {} },
        cursor: null,
        limit: 5,
        options: { sandbox: true },
      },
    });
    expect(sandboxRes.data.opportunities).toHaveLength(1);
    expect(sandboxRes.data.opportunities[0]?.title).toBe(
      "JobsPipe Sandbox Engineer",
    );

    const directExpander = createOpenAICompatibleQueryExpander(
      { baseUrl: "https://api.openai.com/v1" },
      {
        fetch: upstreamFetch,
        resolveCredential: (name) => DIRECT_ENV[name],
      },
    );
    const gwExpander = createGatewayQueryExpander(gwClient);
    const directExpanded = await directExpander.expand("TypeScript Engineer", {
      model: "gpt-4o-mini",
      signal: new AbortController().signal,
    });
    const gwExpanded = await gwExpander.expand("TypeScript Engineer", {
      model: "gpt-4o-mini",
      signal: new AbortController().signal,
    });
    expect(gwExpanded).toEqual(directExpanded);
  });
});
