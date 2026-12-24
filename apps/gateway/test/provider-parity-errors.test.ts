import { describe, expect, it } from "vitest";
import {
  ProviderRegistry,
  SearchEngine,
  type SearchResult,
} from "@workspace/core";
import { createGatewaySearchProvider } from "@workspace/gateway-client";
import { createExaProvider } from "@workspace/providers";
import {
  FIXED_TIME,
  DIRECT_ENV,
  createInstantClock,
  normalizeResultForParity,
  createTestGatewayClient,
  jsonRes,
} from "./provider-parity-helpers.js";

describe("Direct/Gateway error and quota decision parity", () => {
  it("P1: preserves Direct/Gateway Core decisions for 401/403, 402, 429 w/ Retry-After, 5xx, 400, invalid JSON/schema, timeouts, partial errors, and pre-dispatch quota rejection", async () => {
    const scenarios: {
      name: string;
      policy?: { retries?: number; requestBudget?: number };
      responder: (callIndex: number, init?: RequestInit) => Response;
      assertExtra?: (result: SearchResult) => void;
    }[] = [
      {
        name: "HTTP 401 unauthorized (provider-wide terminal stop)",
        responder: () => new Response("Unauthorized", { status: 401 }),
        assertExtra: (res) => {
          expect(res.metadata.providers[0]?.stopReason).toBe("unauthorized");
          expect(res.metadata.providers[0]?.executedUnits).toBe(1);
          expect(res.metadata.usage.requests).toBe(1);
        },
      },
      {
        name: "HTTP 403 forbidden (provider-wide terminal stop)",
        responder: () => new Response("Forbidden", { status: 403 }),
        assertExtra: (res) => {
          expect(res.metadata.providers[0]?.stopReason).toBe("unauthorized");
          expect(res.metadata.providers[0]?.executedUnits).toBe(1);
          expect(res.metadata.usage.requests).toBe(1);
        },
      },
      {
        name: "HTTP 402 upstream credit exhaustion (non-retryable provider-wide stop across scopes)",
        policy: { retries: 2, requestBudget: 4 },
        responder: () => new Response("Payment Required", { status: 402 }),
        assertExtra: (res) => {
          expect(res.metadata.providers[0]?.stopReason).toBe("error");
          expect(res.metadata.providers[0]?.executedUnits).toBe(1);
          expect(res.metadata.usage.requests).toBe(1);
          expect(res.metadata.usage.retries).toBe(0);
          expect(res.errors[0]?.code).toBe("rate-limited");
          expect(res.errors[0]?.retryable).toBe(false);
        },
      },
      {
        name: "HTTP 429 with Retry-After recovers after retry",
        policy: { retries: 1, requestBudget: 4 },
        responder: (callIndex) =>
          callIndex === 0
            ? new Response("Too Many Requests", {
                status: 429,
                headers: { "Retry-After": "1" },
              })
            : jsonRes({
                results: [
                  {
                    title: "Recovered Engineer",
                    url: "https://boards.greenhouse.io/rec/jobs/501",
                    text: "Remote TypeScript role",
                  },
                ],
              }),
        assertExtra: (res) => {
          expect(res.metadata.usage.retries).toBe(1);
          expect(res.opportunities.length).toBeGreaterThanOrEqual(1);
        },
      },
      {
        name: "HTTP 429 retry exhaustion triggers provider-wide stop",
        policy: { retries: 1, requestBudget: 4 },
        responder: () =>
          new Response("Too Many Requests", {
            status: 429,
            headers: { "Retry-After": "1" },
          }),
        assertExtra: (res) => {
          expect(res.metadata.providers[0]?.stopReason).toBe("error");
          expect(res.metadata.providers[0]?.executedUnits).toBe(1);
          expect(res.metadata.usage.requests).toBe(2);
          expect(res.metadata.usage.retries).toBe(1);
          expect(res.errors[0]?.code).toBe("rate-limited");
          expect(res.errors[0]?.retryable).toBe(true);
          expect(res.errors[0]?.retryAfterMs).toBe(1000);
        },
      },
      {
        name: "HTTP 400 upstream bad request maps to non-retryable invalid-request and isolates to scope",
        policy: { retries: 2, requestBudget: 4 },
        responder: (_callIndex, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          return body.includes("boards.greenhouse.io")
            ? new Response("Bad Request", { status: 400 })
            : jsonRes({
                results: [
                  {
                    title: "Second Scope Job",
                    url: "https://wellfound.com/jobs/997-engineer",
                    text: "We are hiring a remote TypeScript engineer",
                  },
                ],
              });
        },
        assertExtra: (res) => {
          expect(res.metadata.status).toBe("partial");
          expect(res.metadata.usage.requests).toBe(2);
          expect(res.metadata.usage.retries).toBe(0);
          expect(res.errors[0]?.code).toBe("invalid-request");
          expect(res.errors[0]?.retryable).toBe(false);
        },
      },
      {
        name: "Retryable HTTP 503 isolates to scope while second scope succeeds",
        policy: { retries: 1, requestBudget: 4 },
        responder: (_callIndex, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          return body.includes("boards.greenhouse.io")
            ? new Response("Service Unavailable", { status: 503 })
            : jsonRes({
                results: [
                  {
                    title: "Second Scope Job",
                    url: "https://wellfound.com/jobs/999-engineer",
                    text: "We are hiring a remote TypeScript engineer",
                  },
                ],
              });
        },
        assertExtra: (res) => {
          expect(res.metadata.status).toBe("partial");
          expect(res.metadata.usage.requests).toBe(3);
          expect(res.metadata.usage.retries).toBe(1);
          expect(res.errors[0]?.code).toBe("unavailable");
        },
      },
      {
        name: "Non-retryable HTTP 501 isolates to scope without retrying",
        policy: { retries: 2, requestBudget: 4 },
        responder: (callIndex) =>
          callIndex === 0
            ? new Response("Not Implemented", { status: 501 })
            : jsonRes({
                results: [
                  {
                    title: "Second Scope Job",
                    url: "https://wellfound.com/jobs/998-engineer",
                    text: "We are hiring a remote TypeScript engineer",
                  },
                ],
              }),
        assertExtra: (res) => {
          expect(res.metadata.usage.requests).toBe(2);
          expect(res.metadata.usage.retries).toBe(0);
          expect(res.errors[0]?.code).toBe("unavailable");
          expect(res.errors[0]?.retryable).toBe(false);
        },
      },
      {
        name: "Invalid JSON maps to invalid-response (scope-level, non-retryable)",
        policy: { retries: 1, requestBudget: 4 },
        responder: (callIndex) =>
          callIndex === 0
            ? new Response("{not valid json", {
                status: 200,
                headers: { "Content-Type": "application/json" },
              })
            : jsonRes({ results: [] }),
        assertExtra: (res) => {
          expect(res.metadata.usage.requests).toBe(2);
          expect(res.metadata.usage.retries).toBe(0);
          expect(res.errors[0]?.code).toBe("invalid-response");
        },
      },
      {
        name: "Invalid provider response schema maps to invalid-response",
        policy: { retries: 1, requestBudget: 4 },
        responder: (callIndex) =>
          callIndex === 0
            ? jsonRes({ unexpected: true })
            : jsonRes({ results: [] }),
        assertExtra: (res) => {
          expect(res.metadata.usage.requests).toBe(2);
          expect(res.errors[0]?.code).toBe("invalid-response");
        },
      },
      {
        name: "HTTP 408 upstream timeout retries once and maps to timeout",
        policy: { retries: 1, requestBudget: 4 },
        responder: (_callIndex, init) => {
          const body = typeof init?.body === "string" ? init.body : "";
          return body.includes("boards.greenhouse.io")
            ? new Response("Request Timeout", { status: 408 })
            : jsonRes({ results: [] });
        },
        assertExtra: (res) => {
          expect(res.metadata.usage.requests).toBe(3);
          expect(res.metadata.usage.retries).toBe(1);
          expect(res.errors[0]?.code).toBe("timeout");
        },
      },
      {
        name: "Partial page with valid job plus malformed row preserves both opportunity and invalid-response error",
        policy: { retries: 0, requestBudget: 4 },
        responder: (callIndex) =>
          callIndex === 0
            ? jsonRes({
                results: [
                  {
                    title: "Valid ATS Role",
                    url: "https://boards.greenhouse.io/partial/jobs/701",
                    text: "Remote TypeScript engineer",
                  },
                  {
                    // Missing required url -> triggers invalid-response error alongside valid opportunity
                    title: "Broken Row",
                  },
                ],
              })
            : jsonRes({ results: [] }),
        assertExtra: (res) => {
          expect(res.opportunities).toHaveLength(1);
          expect(res.errors.some((e) => e.code === "invalid-response")).toBe(
            true,
          );
          expect(res.metadata.usage.requests).toBe(2);
        },
      },
    ];

    const scopeOpts = {
      scopeStrategy: "per-scope" as const,
      scopes: ["ats", "job-boards"] as ["ats", "job-boards"],
    };

    for (const scenario of scenarios) {
      let directCalls = 0;
      const directFetch = (async (_input: unknown, init?: RequestInit) =>
        scenario.responder(directCalls++, init)) as typeof fetch;

      let gwCalls = 0;
      const gwFetch = (async (_input: unknown, init?: RequestInit) =>
        scenario.responder(gwCalls++, init)) as typeof fetch;

      const directAdapter = createExaProvider(scopeOpts, {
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
          options: scopeOpts,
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

    // Gateway quota rejection BEFORE upstream dispatch: 0 upstream requests, immediate non-retryable rate-limited stop
    let upstreamCallsOnQuota = 0;
    const tightQuotaClient = await createTestGatewayClient({
      dailyQuotaUnits: 1,
      upstreamFetch: (async () => {
        upstreamCallsOnQuota++;
        return jsonRes({
          results: [
            {
              title: "First Scope Role",
              url: "https://boards.greenhouse.io/quota/jobs/1",
              text: "Remote TypeScript engineer",
            },
          ],
        });
      }) as typeof fetch,
    });
    const exaPlanner = createExaProvider(scopeOpts, {});
    const quotaReg = new ProviderRegistry();
    quotaReg.register(
      createGatewaySearchProvider({
        id: "exa",
        capabilities: exaPlanner.capabilities,
        options: scopeOpts,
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
    // Only the 1 dispatched upstream call is counted; the quota-rejected 2nd scope adds 0 upstream requests!
    expect(quotaResult.metadata.usage.requests).toBe(1);
    expect(quotaResult.metadata.usage.retries).toBe(0);
    expect(quotaResult.errors[0]?.code).toBe("rate-limited");
    expect(quotaResult.errors[0]?.retryable).toBe(false);
  });
});
