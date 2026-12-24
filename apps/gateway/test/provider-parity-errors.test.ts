import { describe, expect, it } from "vitest";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import { createGatewaySearchProvider } from "@workspace/gateway-client";
import { createExaProvider } from "@workspace/providers";
import {
  parityErrorScopeOpts,
  parityErrorScenarios,
  quotaUpstreamResponse,
} from "./fixtures/provider-parity-error-scenarios.js";
import {
  FIXED_TIME,
  DIRECT_ENV,
  createInstantClock,
  normalizeResultForParity,
  createTestGatewayClient,
} from "./provider-parity-helpers.js";

describe("Direct/Gateway error and quota decision parity", () => {
  it("P1: preserves Direct/Gateway Core decisions for 401/403, 402, 429 w/ Retry-After, 5xx, 400, invalid JSON/schema, timeouts, partial errors, and pre-dispatch quota rejection", async () => {
    for (const scenario of parityErrorScenarios) {
      let directCalls = 0;
      const directFetch = (async (_input: unknown, init?: RequestInit) =>
        scenario.responder(directCalls++, init)) as typeof fetch;

      let gwCalls = 0;
      const gwFetch = (async (_input: unknown, init?: RequestInit) =>
        scenario.responder(gwCalls++, init)) as typeof fetch;

      const directAdapter = createExaProvider(parityErrorScopeOpts, {
        fetch: directFetch,
        now: () => FIXED_TIME,
        resolveCredential: (n) => DIRECT_ENV[n],
      });
      const directReg = new ProviderRegistry();
      directReg.register(directAdapter);
      const directEngine = new SearchEngine(directReg, createInstantClock());

      const gwClient = await createTestGatewayClient({
        upstreamFetch: gwFetch,
      });
      const gwReg = new ProviderRegistry();
      gwReg.register(
        createGatewaySearchProvider({
          id: "exa",
          capabilities: directAdapter.capabilities,
          options: parityErrorScopeOpts,
          planExecution: directAdapter.planExecution,
          client: gwClient,
        }),
      );
      const gwEngine = new SearchEngine(gwReg, createInstantClock());

      const directResult = await directEngine.search(
        { query: "TypeScript Engineer" },
        { providers: ["exa"], policy: scenario.policy },
      );
      const gwResult = await gwEngine.search(
        { query: "TypeScript Engineer" },
        { providers: ["exa"], policy: scenario.policy },
      );

      expect(normalizeResultForParity(gwResult), scenario.name).toEqual(
        normalizeResultForParity(directResult),
      );
      scenario.assertExtra?.(gwResult);
    }

    let upstreamCallsOnQuota = 0;
    const tightQuotaClient = await createTestGatewayClient({
      dailyQuotaUnits: 1,
      upstreamFetch: (async () => {
        upstreamCallsOnQuota++;
        return quotaUpstreamResponse();
      }) as typeof fetch,
    });
    const exaPlanner = createExaProvider(parityErrorScopeOpts, {});
    const quotaReg = new ProviderRegistry();
    quotaReg.register(
      createGatewaySearchProvider({
        id: "exa",
        capabilities: exaPlanner.capabilities,
        options: parityErrorScopeOpts,
        planExecution: exaPlanner.planExecution,
        client: tightQuotaClient,
      }),
    );
    const quotaResult = await new SearchEngine(
      quotaReg,
      createInstantClock(),
    ).search(
      { query: "TypeScript Engineer" },
      { providers: ["exa"], policy: { retries: 2, requestBudget: 4 } },
    );
    expect(upstreamCallsOnQuota).toBe(1);
    expect(quotaResult.metadata.status).toBe("partial");
    expect(quotaResult.opportunities).toHaveLength(1);
    expect(quotaResult.metadata.usage.requests).toBe(1);
    expect(quotaResult.metadata.usage.retries).toBe(0);
    expect(quotaResult.errors[0]?.code).toBe("rate-limited");
    expect(quotaResult.errors[0]?.retryable).toBe(false);
  });
});
