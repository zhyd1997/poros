import { env } from "cloudflare:workers";
import type { SearchClock, SearchResult } from "@workspace/core";
import { GatewayClient } from "@workspace/gateway-client";
import { createGatewayApp } from "../src/app.js";
import { sha256Hex } from "../src/auth/principals.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import type { GatewayRuntimeConfig } from "../src/config.js";

export const GATEWAY_TOKEN = "pgw_full_parity_suite_token_0123456789";
export const FIXED_TIME = new Date("2026-12-06T12:00:00Z");

export const ALL_CREDENTIALS = {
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

export const DIRECT_ENV: Record<string, string> = {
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

export function createInstantClock(): SearchClock {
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

export function normalizeResultForParity(result: SearchResult) {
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

export function createPermissiveRateLimitEnv(): CloudflareBindings {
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

export async function createTestGatewayClient(params: {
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

export function jsonRes(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}
