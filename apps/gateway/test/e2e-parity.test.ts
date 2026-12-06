import { adminSecretsStore } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ProviderRegistry, SearchEngine } from "@workspace/core";
import {
  GatewayClient,
  createGatewaySearchProvider,
} from "@workspace/gateway-client";
import {
  createExaProvider,
  createJobsPipeProvider,
} from "@workspace/providers";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex } from "../src/auth/principals.js";

const GATEWAY_TOKEN = "pgw_e2e_parity_token_0123456789abcdef";
const FIXED_TIME = new Date("2026-12-06T12:00:00Z");

const DETERMINISTIC_CLOCK = {
  now: () => FIXED_TIME.getTime(),
  monotonic: () => 0,
  schedule: (cb: () => void, ms: number) => {
    const t = setTimeout(cb, ms);
    return () => clearTimeout(t);
  },
  random: () => 0,
};

function createDeterministicUpstreamFetch(
  expectedExaKey: string,
  expectedJobsPipeKey: string,
) {
  return async (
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

    if (url === "https://api.exa.ai/search") {
      expect(headers.get("x-api-key")).toBe(expectedExaKey);
      return new Response(
        JSON.stringify({
          results: [
            {
              title: "Senior TypeScript Engineer",
              url: "https://boards.greenhouse.io/poros/jobs/9001",
              publishedDate: "2026-12-05T10:00:00Z",
              text:
                "Remote TypeScript React role. " +
                "Padding ".repeat(300) +
                " Required experience with Rust and WebGPU.",
            },
          ],
          costDollars: { total: 0.004 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url === "https://api.jobspipe.dev/v1/jobs/search") {
      expect(headers.get("authorization")).toBe(
        "Bearer " + expectedJobsPipeKey,
      );
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "jp-9001",
              job_title: "Senior TypeScript Engineer",
              company: "Poros Inc",
              location: "Remote",
              remote: true,
              employment_type: "full-time",
              date_posted: "2026-12-05",
              technology_slugs: ["TypeScript", "React"],
              description:
                "Build high-reliability developer platforms in TypeScript.",
              final_url: "https://boards.greenhouse.io/poros/jobs/9001",
            },
            {
              id: "jp-9002",
              job_title: "Platform Infrastructure Engineer",
              company: "EdgeCo",
              location: "Berlin, Germany",
              remote: true,
              employment_type: "full-time",
              date_posted: "2026-12-04",
              technology_slugs: ["TypeScript", "Cloudflare"],
              description:
                "Operate distributed edge gateways with WebGPU analytics.",
              final_url:
                "https://jobs.lever.co/edgeco/550e8400-e29b-41d4-a716-446655440000",
            },
          ],
          metadata: { next_cursor: null },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("Not Found", { status: 404 });
  };
}

describe("End-to-End Direct vs Cloudflare Worker Gateway Parity", () => {
  it("produces identical deduplicated, filtered, and ranked SearchResult envelopes across Direct and Gateway modes", async () => {
    const fakeExaKey = "exa_parity_secret_0001";
    const fakeJobsPipeKey = "jp_parity_secret_0002";

    using exaAdmin = adminSecretsStore(env.SECRET_EXA_API_KEY);
    using jpAdmin = adminSecretsStore(env.SECRET_JOBSPIPE_API_KEY);
    await exaAdmin.create(fakeExaKey);
    await jpAdmin.create(fakeJobsPipeKey);

    const upstreamFetch = createDeterministicUpstreamFetch(
      fakeExaKey,
      fakeJobsPipeKey,
    );
    const exaOptions = {
      scopeStrategy: "per-scope" as const,
      scopes: ["ats" as const],
    };

    // 1. Direct execution (credentials passed directly to local providers)
    const directRegistry = new ProviderRegistry();
    directRegistry.register(
      createExaProvider(exaOptions, {
        fetch: upstreamFetch as typeof fetch,
        now: () => FIXED_TIME,
        resolveCredential: (name) =>
          name === "EXA_API_KEY" ? fakeExaKey : undefined,
      }),
    );
    directRegistry.register(
      createJobsPipeProvider(
        {},
        {
          fetch: upstreamFetch as typeof fetch,
          now: () => FIXED_TIME,
          resolveCredential: (name) =>
            name === "JOBSPIPE_API_KEY" ? fakeJobsPipeKey : undefined,
        },
      ),
    );
    const directEngine = new SearchEngine(directRegistry, DETERMINISTIC_CLOCK);
    const searchRequest = {
      query: "TypeScript Engineer",
      filters: {
        remote: true,
        includeKeywords: ["WebGPU"],
      },
      preferences: {
        skills: ["TypeScript", "React"],
      },
    };
    const directResult = await directEngine.search(searchRequest, {
      providers: ["exa", "jobspipe"],
    });

    // 2. Gateway execution (client has ZERO provider keys; Secrets Store + Quota DO run inside workerd)
    const gatewayApp = createGatewayApp({
      now: () => FIXED_TIME,
      fetch: upstreamFetch as typeof fetch,
      principalsConfig: {
        schemaVersion: 1,
        principals: [
          {
            id: "parity-agent",
            enabled: true,
            tokenSha256: await sha256Hex(GATEWAY_TOKEN),
            allowedProviders: ["exa", "jobspipe"],
            allowedOperations: ["search"],
            rateLimitTier: "standard",
            dailyQuotaUnits: 100,
          },
        ],
      },
      logSink: () => {},
    });

    const gatewayClient = new GatewayClient(
      {
        baseUrl: "https://gateway.test",
        token: GATEWAY_TOKEN,
      },
      {
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          const req =
            url instanceof Request ? url : new Request(String(url), init);
          return gatewayApp.fetch(req, env);
        }) as typeof fetch,
      },
    );

    const exaPlanner = createExaProvider(exaOptions, {});
    const gatewayRegistry = new ProviderRegistry();
    gatewayRegistry.register(
      createGatewaySearchProvider({
        id: "exa",
        capabilities: exaPlanner.capabilities,
        options: exaOptions,
        planExecution: exaPlanner.planExecution,
        client: gatewayClient,
      }),
    );
    gatewayRegistry.register(
      createGatewaySearchProvider({
        id: "jobspipe",
        capabilities: createJobsPipeProvider({}, {}).capabilities,
        client: gatewayClient,
      }),
    );

    const gatewayEngine = new SearchEngine(
      gatewayRegistry,
      DETERMINISTIC_CLOCK,
    );
    const gatewayResult = await gatewayEngine.search(searchRequest, {
      providers: ["exa", "jobspipe"],
    });

    // Assert complete parity: deduplication, keyword filtering beyond 2000-char excerpt,
    // ranking scores, matchStatus, contributions, and counts match identically!
    expect(directResult.metadata.status).toBe("complete");
    expect(gatewayResult.metadata.status).toBe("complete");
    expect(gatewayResult.opportunities).toHaveLength(2);
    expect(gatewayResult.opportunities).toEqual(directResult.opportunities);
    expect(gatewayResult.metadata.counts).toEqual(directResult.metadata.counts);
    expect(gatewayResult.metadata.usage).toEqual(directResult.metadata.usage);
    expect(gatewayResult.errors).toEqual(directResult.errors);

    // Verify DO quota actually recorded the 2 provider calls (1 exa + 1 jobspipe)
    const quotaStub = env.QUOTA_COORDINATOR.getByName("global");
    const snapshot = await quotaStub.getUsageSnapshot(
      "parity-agent",
      "exa",
      FIXED_TIME.getTime(),
    );
    expect(snapshot.principalUsed).toBe(2);
    expect(snapshot.providerUsed).toBe(1);
  });
});
