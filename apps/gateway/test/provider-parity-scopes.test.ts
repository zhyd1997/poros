import { describe, expect, it } from "vitest";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  createGatewayQueryExpander,
  createGatewaySearchProvider,
} from "@workspace/gateway-client";
import { createOpenAICompatibleQueryExpander } from "@workspace/llm";
import {
  createExaProvider,
  createFirecrawlProvider,
} from "@workspace/providers";
import {
  FIXED_TIME,
  DIRECT_ENV,
  createInstantClock,
  normalizeResultForParity,
  createTestGatewayClient,
  jsonRes,
} from "./provider-parity-helpers.js";

describe("Direct/Gateway scope-aware scheduling parity", () => {
  it("preserves v0.1.3 Exa & Firecrawl scope-aware scheduling, budgets, scope isolation, and LLM expansion parity", async () => {
    for (const providerId of ["exa", "firecrawl"] as const) {
      const dispatchOrderDirect: string[] = [];
      const dispatchOrderGateway: string[] = [];

      const makeUpstreamFetch = (tracker: string[]) =>
        (async (input: string | URL | Request, init?: RequestInit) => {
          const url = typeof input === "string" ? input : String(input);
          if (url === "https://api.openai.com/v1/chat/completions") {
            return jsonRes({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      queries: ["UI Systems Engineer"],
                    }),
                  },
                },
              ],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            });
          }

          const body = JSON.parse(String(init?.body ?? "{}")) as {
            query?: string;
            includeDomains?: string[];
          };
          const q = body.query ?? "";
          const isAts =
            body.includeDomains?.includes("boards.greenhouse.io") ||
            q.includes("greenhouse.io");
          const isBoards =
            body.includeDomains?.includes("wellfound.com") ||
            q.includes("wellfound.com");
          const isOss =
            body.includeDomains?.includes("algora.io") ||
            q.includes("algora.io");
          const scopeLabel = isAts
            ? "ats"
            : isBoards
              ? "job-boards"
              : isOss
                ? "open-source"
                : "combined";
          tracker.push(
            `${scopeLabel}:${q.includes("UI Systems") ? "expanded" : "orig"}`,
          );

          // Scope-level failure isolation: job-boards fails with HTTP 503 while ats & open-source succeed!
          if (scopeLabel === "job-boards") {
            return new Response("upstream 503", { status: 503 });
          }

          const makeItem = (title: string, itemUrl: string, text: string) =>
            providerId === "exa"
              ? { title, url: itemUrl, text }
              : { title, url: itemUrl, description: text };

          const items =
            scopeLabel === "ats"
              ? [
                  makeItem(
                    "Staff Frontend Engineer",
                    "https://boards.greenhouse.io/scope/jobs/101",
                    "Remote TypeScript role " +
                      "pad ".repeat(550) +
                      " HiddenKeywordWasm",
                  ),
                  makeItem(
                    "Senior Frontend Engineer",
                    "https://boards.greenhouse.io/scope/jobs/102",
                    "Remote TypeScript role with HiddenKeywordWasm",
                  ),
                ]
              : [
                  makeItem(
                    "Bounty: WebAssembly Compiler Fix $2000",
                    "https://algora.io/acme/bounties/55",
                    "Paid open source bounty $2000 USD with HiddenKeywordWasm",
                  ),
                ];

          return providerId === "exa"
            ? jsonRes({ results: items })
            : jsonRes({ success: true, data: { web: items } });
        }) as typeof fetch;

      const options = {
        scopeStrategy: "per-scope" as const,
        scopes: ["ats", "job-boards", "open-source"] as (
          | "ats"
          | "job-boards"
          | "open-source"
        )[],
      };

      const directFetch = makeUpstreamFetch(dispatchOrderDirect);
      const gatewayFetch = makeUpstreamFetch(dispatchOrderGateway);

      const directAdapter =
        providerId === "exa"
          ? createExaProvider(options, {
              fetch: directFetch,
              now: () => FIXED_TIME,
              resolveCredential: (n) => DIRECT_ENV[n],
            })
          : createFirecrawlProvider(options, {
              fetch: directFetch,
              now: () => FIXED_TIME,
              resolveCredential: (n) => DIRECT_ENV[n],
            });
      const directReg = new ProviderRegistry();
      directReg.register(directAdapter);
      const directExpander = createOpenAICompatibleQueryExpander(
        { baseUrl: "https://api.openai.com/v1" },
        { fetch: directFetch, resolveCredential: (n) => DIRECT_ENV[n] },
      );
      const directEngine = new SearchEngine(directReg, createInstantClock(), [
        directExpander,
      ]);

      const gwClient = await createTestGatewayClient({
        upstreamFetch: gatewayFetch,
      });
      const gwReg = new ProviderRegistry();
      gwReg.register(
        createGatewaySearchProvider({
          id: providerId,
          capabilities: directAdapter.capabilities,
          options,
          planExecution: directAdapter.planExecution,
          client: gwClient,
        }),
      );
      const gwEngine = new SearchEngine(gwReg, createInstantClock(), [
        createGatewayQueryExpander(gwClient),
      ]);

      // 1. Original-query prioritization + scope-level failure isolation + request-budget exhaustion (4 units across 6 planned)
      const searchReq = {
        query: "Frontend Engineer",
        filters: { includeKeywords: ["HiddenKeywordWasm"] },
      };
      const searchOpts = {
        providers: [providerId],
        llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
        policy: { requestBudget: 4, retries: 0 },
      };

      const directRes = await directEngine.search(searchReq, searchOpts);
      const gwRes = await gwEngine.search(searchReq, searchOpts);

      expect(normalizeResultForParity(gwRes)).toEqual(
        normalizeResultForParity(directRes),
      );
      // Original query ran across all 3 scopes BEFORE expanded query ran
      expect(dispatchOrderDirect.slice(0, 3)).toEqual([
        "ats:orig",
        "job-boards:orig",
        "open-source:orig",
      ]);
      expect(dispatchOrderGateway).toEqual(dispatchOrderDirect);
      expect(gwRes.metadata.status).toBe("partial");
      expect(gwRes.opportunities.length).toBeGreaterThanOrEqual(2);
      const scopesMeta = gwRes.metadata.providers[0]?.scopes ?? [];
      expect(scopesMeta.find((s) => s.scope === "job-boards")?.status).toBe(
        "failed",
      );
      expect(scopesMeta.find((s) => s.scope === "ats")?.valid).toBeGreaterThan(
        0,
      );

      // 2. Candidate-budget exhaustion parity (maxCandidates: 1)
      const directCapRes = await directEngine.search(
        { query: "Frontend Engineer" },
        {
          providers: [providerId],
          policy: { requestBudget: 4, retries: 0, maxCandidates: 1 },
        },
      );
      const gwCapRes = await gwEngine.search(
        { query: "Frontend Engineer" },
        {
          providers: [providerId],
          policy: { requestBudget: 4, retries: 0, maxCandidates: 1 },
        },
      );
      expect(normalizeResultForParity(gwCapRes)).toEqual(
        normalizeResultForParity(directCapRes),
      );
      expect(gwCapRes.metadata.providers[0]?.stopReason).toBe(
        "candidate-limit",
      );

      // 3. Combined strategy parity
      const combinedOptions = {
        scopeStrategy: "combined" as const,
        scopes: ["ats"] as ["ats"],
      };
      const directCombinedAdapter =
        providerId === "exa"
          ? createExaProvider(combinedOptions, {
              fetch: directFetch,
              now: () => FIXED_TIME,
              resolveCredential: (n) => DIRECT_ENV[n],
            })
          : createFirecrawlProvider(combinedOptions, {
              fetch: directFetch,
              now: () => FIXED_TIME,
              resolveCredential: (n) => DIRECT_ENV[n],
            });
      const dcReg = new ProviderRegistry();
      dcReg.register(directCombinedAdapter);
      const gcReg = new ProviderRegistry();
      gcReg.register(
        createGatewaySearchProvider({
          id: providerId,
          capabilities: directCombinedAdapter.capabilities,
          options: combinedOptions,
          planExecution: directCombinedAdapter.planExecution,
          client: gwClient,
        }),
      );
      const dcRes = await new SearchEngine(dcReg, createInstantClock()).search(
        { query: "Frontend Engineer" },
        { providers: [providerId], policy: { retries: 0 } },
      );
      const gcRes = await new SearchEngine(gcReg, createInstantClock()).search(
        { query: "Frontend Engineer" },
        { providers: [providerId], policy: { retries: 0 } },
      );
      expect(normalizeResultForParity(gcRes)).toEqual(
        normalizeResultForParity(dcRes),
      );
    }
  });
});
