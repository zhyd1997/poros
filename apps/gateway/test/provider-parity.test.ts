import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  ProviderRegistry,
  SearchEngine,
  type SearchClock,
  type SearchResult,
} from "@workspace/core";
import {
  GatewayClient,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
} from "@workspace/gateway-client";
import { createOpenAICompatibleQueryExpander } from "@workspace/llm";
import {
  createExaProvider,
  createFirecrawlProvider,
  createGreenhouseProvider,
  createHeadcountLabsProvider,
  createJoboProvider,
  createJobPostingsProvider,
  createJobsPipeProvider,
  createMockProvider,
  createSerpApiProvider,
  createTheirStackProvider,
} from "@workspace/providers";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import type { GatewayRuntimeConfig } from "../src/config.js";

const GATEWAY_TOKEN = "pgw_full_parity_suite_token_0123456789";
const FIXED_TIME = new Date("2026-12-06T12:00:00Z");

const ALL_CREDENTIALS = {
  exa: { kind: "api-key" as const, values: { EXA_API_KEY: "exa_key_0001" } },
  firecrawl: {
    kind: "api-key" as const,
    values: { FIRECRAWL_API_KEY: "fc_key_0002" },
  },
  greenhouse: { kind: "none" as const, values: {} },
  "headcount-labs": {
    kind: "api-key" as const,
    values: { HEADCOUNTLABS_API_KEY: "hcl_key_0003" },
  },
  jobo: { kind: "api-key" as const, values: { JOBO_API_KEY: "jobo_key_0004" } },
  jobpostings: {
    kind: "api-key" as const,
    values: { JOBPOSTINGS_API_KEY: "jpapi_key_0005" },
  },
  jobspipe: {
    kind: "api-key" as const,
    values: { JOBSPIPE_API_KEY: "jpipe_key_0006" },
  },
  mock: { kind: "none" as const, values: {} },
  serpapi: {
    kind: "api-key" as const,
    values: {
      SERPAPI_API_KEY: "serp_key_0007",
      SERPAPI_KEY: "serp_key_0007",
    },
  },
  theirstack: {
    kind: "api-key" as const,
    values: { THEIRSTACK_API_KEY: "ts_key_0008" },
  },
  "openai-compatible": {
    kind: "api-key" as const,
    values: { OPENAI_API_KEY: "openai_key_0009" },
  },
};

const DIRECT_ENV: Record<string, string> = {
  EXA_API_KEY: "exa_key_0001",
  FIRECRAWL_API_KEY: "fc_key_0002",
  HEADCOUNTLABS_API_KEY: "hcl_key_0003",
  JOBO_API_KEY: "jobo_key_0004",
  JOBPOSTINGS_API_KEY: "jpapi_key_0005",
  JOBSPIPE_API_KEY: "jpipe_key_0006",
  SERPAPI_API_KEY: "serp_key_0007",
  THEIRSTACK_API_KEY: "ts_key_0008",
  OPENAI_API_KEY: "openai_key_0009",
};

function createInstantClock(): SearchClock {
  let elapsed = 0;
  return {
    now: () => FIXED_TIME.getTime(),
    monotonic: () => elapsed,
    schedule(cb, ms) {
      const delayMs = ms <= 2_000 ? 1 : ms;
      const timer = setTimeout(() => {
        elapsed += ms;
        cb();
      }, delayMs);
      return () => clearTimeout(timer);
    },
    random: () => 0,
  };
}

function normalizeResultForParity(result: SearchResult) {
  return {
    schemaVersion: result.schemaVersion,
    opportunities: result.opportunities,
    errors: result.errors,
    metadata: {
      status: result.metadata.status,
      counts: result.metadata.counts,
      usage: result.metadata.usage,
      ...(result.metadata.expansion
        ? { expansion: result.metadata.expansion }
        : {}),
      providers: result.metadata.providers.map(
        ({ latencyMs: _ignored, ...rest }) => rest,
      ),
    },
  };
}

function createPermissiveRateLimitEnv(): CloudflareBindings {
  const allow = {
    async limit() {
      return { success: true };
    },
  };
  return {
    ...env,
    RL_PREAUTH: allow,
    RL_UNAUTHENTICATED: allow,
    RL_PRINCIPAL_STANDARD: allow,
    RL_PRINCIPAL_RESTRICTED: allow,
    RL_PRINCIPAL_EXPENSIVE: allow,
  } as unknown as CloudflareBindings;
}

async function createTestGatewayClient(params: {
  upstreamFetch: typeof fetch;
  runtimeConfig?: Partial<GatewayRuntimeConfig>;
  dailyQuotaUnits?: number;
  allowedProviders?: string[];
}) {
  const runtimeConfig: GatewayRuntimeConfig = {
    envName: "test",
    enableMockProvider: true,
    maxTimeoutMs: 5000,
    defaultProviderDailyQuota: 10_000,
    providerDailyQuotas: {},
    operationQuotaUnits: { search: 1, expand: 2 },
    llmPolicy: {
      enabled: true,
      baseUrl: "https://api.openai.com/v1",
      allowedModels: ["gpt-4o-mini"],
      maxTokens: 200,
      maxQueries: 2,
    },
    ...params.runtimeConfig,
  };

  const app = createGatewayApp({
    now: () => FIXED_TIME,
    fetch: params.upstreamFetch,
    runtimeConfig,
    credentialResolver: createStaticCredentialResolver(ALL_CREDENTIALS),
    principalsConfig: {
      schemaVersion: 1,
      principals: [
        {
          id: "parity-principal-" + crypto.randomUUID().slice(0, 8),
          enabled: true,
          tokenSha256: await sha256Hex(GATEWAY_TOKEN),
          allowedProviders:
            params.allowedProviders ?? Object.keys(ALL_CREDENTIALS),
          allowedOperations: ["search", "expand"],
          rateLimitTier: "standard",
          dailyQuotaUnits: params.dailyQuotaUnits ?? 10_000,
        },
      ],
    },
    logSink: () => {},
  });

  const testEnv = createPermissiveRateLimitEnv();
  return new GatewayClient(
    {
      baseUrl: "https://gateway.test",
      token: GATEWAY_TOKEN,
    },
    {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        const req =
          url instanceof Request ? url : new Request(String(url), init);
        return app.fetch(req, testEnv);
      }) as typeof fetch,
      now: () => FIXED_TIME.getTime(),
    },
  );
}

function jsonRes(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("All-Provider Offline Gateway Coverage & Direct/Gateway Parity", () => {
  it("achieves Direct/Gateway parity across all 10 built-in providers and OpenAI-compatible expansion", async () => {
    const upstreamFetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      const headers = new Headers(init?.headers);

      // 1. Exa
      if (url === "https://api.exa.ai/search") {
        expect(headers.get("x-api-key")).toBe("exa_key_0001");
        return jsonRes({
          results: [
            {
              title: "Exa TypeScript Engineer",
              url: "https://boards.greenhouse.io/exaco/jobs/1001",
              text:
                "Remote TypeScript role " + "pad ".repeat(600) + "DeepTokenExa",
            },
          ],
          costDollars: { total: 0.003 },
        });
      }

      // 2. Firecrawl
      if (url === "https://api.firecrawl.dev/v2/search") {
        expect(headers.get("authorization")).toBe("Bearer fc_key_0002");
        return jsonRes({
          success: true,
          data: {
            web: [
              {
                title: "Firecrawl TypeScript Engineer",
                url: "https://jobs.lever.co/fcco/550e8400-e29b-41d4-a716-446655440001",
                description:
                  "Remote TypeScript role " +
                  "pad ".repeat(600) +
                  "DeepTokenFc",
              },
            ],
          },
        });
      }

      // 3. Greenhouse (two boards: first board fails with 503, second board succeeds!)
      if (
        url.startsWith(
          "https://boards-api.greenhouse.io/v1/boards/brokenboard/",
        )
      ) {
        return new Response("board unavailable", { status: 503 });
      }
      if (
        url.startsWith("https://boards-api.greenhouse.io/v1/boards/goodboard/")
      ) {
        return jsonRes({
          jobs: [
            {
              id: 42,
              internal_job_id: 99,
              title: "Greenhouse TypeScript Engineer",
              company_name: "GoodBoard Inc",
              absolute_url: "https://boards.greenhouse.io/goodboard/jobs/42",
              location: { name: "Remote" },
              content: "<p>TypeScript distributed systems role.</p>",
              first_published: "2026-12-05T09:00:00Z",
              updated_at: "2026-12-05T10:00:00Z",
            },
          ],
        });
      }

      // 4. Headcount Labs (paginated)
      if (url.startsWith("https://api.headcountlabs.com/v1/jobs?")) {
        expect(headers.get("authorization")).toBe("Bearer hcl_key_0003");
        const parsed = new URL(url);
        const cursor = parsed.searchParams.get("cursor");
        if (!cursor) {
          return jsonRes({
            data: [
              {
                job_id: "hcl-1",
                title: {
                  state: "known",
                  value: "Headcount TypeScript Engineer 1",
                },
                employer_name: { state: "known", value: "HCL Corp" },
                work_arrangement: { state: "known", value: "remote" },
                posted_at: { state: "known", value: "2026-12-05T08:00:00Z" },
                postings: [
                  {
                    source: "ashby",
                    source_posting_id: "p1",
                    posting_url: {
                      state: "known",
                      value:
                        "https://jobs.ashbyhq.com/hcl/550e8400-e29b-41d4-a716-446655440010",
                    },
                  },
                ],
              },
            ],
            next_cursor: "hcl-page-2",
          });
        }
        expect(cursor).toBe("hcl-page-2");
        return jsonRes({
          data: [
            {
              job_id: "hcl-2",
              title: {
                state: "known",
                value: "Headcount TypeScript Engineer 2",
              },
              employer_name: { state: "known", value: "HCL Corp" },
              work_arrangement: { state: "known", value: "remote" },
              postings: [
                {
                  posting_url: {
                    state: "known",
                    value:
                      "https://jobs.ashbyhq.com/hcl/550e8400-e29b-41d4-a716-446655440011",
                  },
                },
              ],
            },
          ],
          next_cursor: null,
        });
      }

      // 5. Jobo
      if (url === "https://connect.jobo.world/api/jobs/search") {
        expect(headers.get("x-api-key")).toBe("jobo_key_0004");
        return jsonRes({
          jobs: [
            {
              id: "jobo-1",
              title: "Jobo TypeScript Engineer",
              company: { name: "Jobo Co" },
              listing_url: "https://example.invalid/jobo/1",
              workplace_type: "remote",
              employment_type: "full-time",
              date_posted: "2026-12-04",
              description: "Build TypeScript APIs.",
            },
          ],
          total: 1,
        });
      }

      // 6. JobPostings
      if (url.startsWith("https://api.jobpostingsapi.com/v1/jobs/search?")) {
        expect(headers.get("x-api-key")).toBe("jpapi_key_0005");
        return jsonRes({
          data: [
            {
              id: "jpapi-1",
              title: "JobPostings TypeScript Engineer",
              company: { name: "JPAPI Co" },
              url: "https://example.invalid/jpapi/1",
              work_arrangement: "remote",
              posted_at: "2026-12-04T12:00:00Z",
              description_snippet: "TypeScript platform role.",
            },
          ],
          meta: { has_more: false, next_cursor: null },
        });
      }

      // 7. JobsPipe (standard key + sandbox mode)
      if (url === "https://api.jobspipe.dev/v1/jobs/search") {
        expect(headers.get("authorization")).toBe("Bearer jpipe_key_0006");
        return jsonRes({
          data: [
            {
              id: "jpipe-1",
              job_title: "JobsPipe TypeScript Engineer",
              company: "JobsPipe Co",
              remote: true,
              final_url: "https://example.invalid/jpipe/1",
              date_posted: "2026-12-04",
              description: "TypeScript backend services.",
            },
          ],
          metadata: { next_cursor: null },
        });
      }
      if (url === "https://api.jobspipe.dev/v1/sandbox/jobs/search") {
        expect(headers.get("authorization")).toBeNull();
        return jsonRes({
          data: [
            {
              id: "jpipe-sandbox-1",
              job_title: "JobsPipe Sandbox Engineer",
              company: "Sandbox Co",
              remote: true,
              final_url: "https://example.invalid/jpipe-sandbox/1",
            },
          ],
          metadata: { next_cursor: null },
        });
      }

      // 8. SerpApi
      if (url.startsWith("https://serpapi.com/search.json?")) {
        const parsed = new URL(url);
        expect(parsed.searchParams.get("api_key")).toBe("serp_key_0007");
        return jsonRes({
          jobs_results: [
            {
              job_id: "serp-1",
              title: "SerpApi TypeScript Engineer",
              company_name: "Serp Co",
              location: "Anywhere",
              share_link: "https://example.invalid/serp/1",
              detected_extensions: { work_from_home: true },
              description: "Remote TypeScript engineering.",
            },
          ],
        });
      }

      // 9. TheirStack
      if (url === "https://api.theirstack.com/v1/jobs/search") {
        expect(headers.get("authorization")).toBe("Bearer ts_key_0008");
        return jsonRes({
          data: [
            {
              id: 777,
              job_title: "TheirStack TypeScript Engineer",
              company: "TS Co",
              remote: true,
              final_url: "https://example.invalid/ts/777",
              date_posted: "2026-12-03",
              description: "TypeScript systems.",
            },
          ],
          metadata: { total_results: 1 },
        });
      }

      // 11. OpenAI-compatible LLM expansion
      if (url === "https://api.openai.com/v1/chat/completions") {
        expect(headers.get("authorization")).toBe("Bearer openai_key_0009");
        return jsonRes({
          choices: [
            {
              message: {
                content: JSON.stringify({ queries: ["Frontend TypeScript"] }),
              },
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 6 },
        });
      }

      return new Response("Not Found: " + url, { status: 404 });
    }) as typeof fetch;

    const deps = {
      fetch: upstreamFetch,
      now: () => FIXED_TIME,
      resolveCredential: (name: string) => DIRECT_ENV[name],
    };
    const gwClient = await createTestGatewayClient({ upstreamFetch });

    const providerSpecs = [
      {
        id: "exa",
        direct: () => createExaProvider({ scopes: ["ats"] }, deps),
        options: { scopes: ["ats"] },
      },
      {
        id: "firecrawl",
        direct: () => createFirecrawlProvider({ scopes: ["ats"] }, deps),
        options: { scopes: ["ats"] },
      },
      {
        id: "greenhouse",
        direct: () =>
          createGreenhouseProvider(
            { boards: ["brokenboard", "goodboard"] },
            deps,
          ),
        options: { boards: ["brokenboard", "goodboard"] },
      },
      {
        id: "headcount-labs",
        direct: () => createHeadcountLabsProvider({}, deps),
      },
      {
        id: "jobo",
        direct: () => createJoboProvider({}, deps),
      },
      {
        id: "jobpostings",
        direct: () => createJobPostingsProvider({}, deps),
      },
      {
        id: "jobspipe",
        direct: () => createJobsPipeProvider({}, deps),
      },
      {
        id: "serpapi",
        direct: () => createSerpApiProvider({}, deps),
      },
      {
        id: "theirstack",
        direct: () => createTheirStackProvider({}, deps),
      },
      {
        id: "mock",
        direct: () => createMockProvider({ pageSize: 1 }),
        options: { pageSize: 1 },
      },
    ];

    for (const spec of providerSpecs) {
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

    // Verify JobsPipe sandbox mode works with zero API keys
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

    // Verify OpenAI-compatible query expansion Direct vs Gateway parity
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

it("runs Exa follow-ups through Gateway authorization and reserves quota for every seed, subpage and summary", async () => {
  const seed = "https://boards.greenhouse.io/example";
  const job = seed + "/jobs/123";
  const options = {
    discovery: { enabled: true, subpages: 2 },
    enrichment: { enabled: true },
  };
  let requests = 0;
  const upstreamFetch = (async (_url: string, init: RequestInit) => {
    requests++;
    const body = JSON.parse(String(init.body));
    if (body.query)
      return jsonRes({ results: [{ title: "Careers", url: seed }] });
    const url = body.urls[0];
    return jsonRes({
      statuses: [{ id: url, status: "success" }],
      results: [
        body.summary
          ? { url, summary: JSON.stringify({ remoteEligible: true }) }
          : { url, subpages: [{ url: job, title: "Frontend Engineer" }] },
      ],
    });
  }) as typeof fetch;
  const direct = createExaProvider(options, {
    fetch: upstreamFetch,
    resolveCredential: () => DIRECT_ENV.EXA_API_KEY,
    now: () => FIXED_TIME,
  });
  const execute = (provider: typeof direct) => {
    const registry = new ProviderRegistry();
    registry.register(provider);
    return new SearchEngine(registry, createInstantClock()).search(
      { query: "Frontend Engineer" },
      { providers: ["exa"], policy: { timeoutMs: 5000 } },
    );
  };
  const expected = await execute(direct);
  expect(requests).toBe(3);
  expect(expected.opportunities[0]?.job.remoteEligible).toBe(true);
  for (const dailyQuotaUnits of [6, 5, 1]) {
    requests = 0;
    const client = await createTestGatewayClient({
      upstreamFetch,
      dailyQuotaUnits,
    });
    const result = await execute(
      createGatewaySearchProvider({ ...direct, client, options }),
    );
    if (dailyQuotaUnits === 6) {
      expect(normalizeResultForParity(result)).toEqual(
        normalizeResultForParity(expected),
      );
    } else {
      expect(result.metadata.status).toBe("partial");
      expect(result.errors[0]?.code).toBe("rate-limited");
      expect(result.opportunities).toHaveLength(dailyQuotaUnits === 5 ? 1 : 0);
    }
    expect(requests).toBe(
      dailyQuotaUnits === 6 ? 3 : dailyQuotaUnits === 5 ? 2 : 1,
    );
    expect(result.metadata.usage.requests).toBe(requests);
  }
  const client = await createTestGatewayClient({ upstreamFetch });
  requests = 0;
  for (const url of [
    "https://127.0.0.1/jobs",
    "https://example.com/jobs?token=secret",
    "https://example.com/jobs/" + GATEWAY_TOKEN,
    "https://example.com/jobs/" + DIRECT_ENV.EXA_API_KEY,
  ]) {
    await expect(
      client.executeSearch("exa", {
        operation: "search",
        input: {
          query: { text: "enrichment", filters: {} },
          cursor: null,
          limit: 1,
          options,
          followUp: { kind: "enrichment", urls: [url] },
        },
      }),
    ).rejects.toThrow();
  }
  const denied = await createTestGatewayClient({
    upstreamFetch,
    allowedProviders: ["mock"],
  });
  await expect(
    denied.executeSearch("exa", {
      operation: "search",
      input: {
        query: { text: "enrichment", filters: {} },
        cursor: null,
        limit: 1,
        options,
        followUp: { kind: "enrichment", urls: [job] },
      },
    }),
  ).rejects.toMatchObject({ status: 403 });
  expect(requests).toBe(0);
});
