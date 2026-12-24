import { env } from "cloudflare:test";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { GatewayServiceBinding, McpWorkerBindings } from "../src/types.js";

export const TOKEN_VALID = "pgw_v032_valid_principal_token_0123456789";
export const TOKEN_EXPIRED = "pgw_v032_expired_principal_token_0000000000";
export const TOKEN_REVOKED = "pgw_v032_revoked_principal_token_1111111111";

export function createMemoryLimiter(limit: number) {
  const buckets = new Map<string, number>();
  return {
    async limit({ key }: { key: string }) {
      const next = (buckets.get(key) ?? 0) + 1;
      buckets.set(key, next);
      return { success: next <= limit };
    },
  };
}

export function makeCapabilities(
  principalId: string,
  options: { allowLlm?: boolean } = {},
): CapabilitiesResponse {
  return {
    apiVersion: "v1",
    principalId,
    providers: [
      {
        id: "mock",
        category: "fixture",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: true,
        quotaUnits: { search: 1 },
      },
      ...(options.allowLlm
        ? [
            {
              id: "openai-compatible" as const,
              category: "llm" as const,
              operations: ["expand" as const],
              available: true,
              requiresConfig: false,
              fixture: false,
              quotaUnits: { expand: 2 },
              allowedModels: ["gpt-4o-mini"],
            },
          ]
        : []),
    ],
    limits: {
      maxRequestBodyBytes: 65536,
      maxResponseBodyBytes: 2097152,
      maxPageSize: 50,
      maxTimeoutMs: 10000,
    },
  };
}

export function createServiceBindingGateway(
  options: {
    allowLlm?: boolean;
    failFirstSearchWith503?: boolean;
    quotaLimit?: number;
  } = {},
) {
  let revoked = false;
  let searchAttempts = 0;
  let expandAttempts = 0;
  let capabilitiesCalls = 0;
  let usedQuota = 0;
  const seenUrls: string[] = [];
  const seenReceivers: boolean[] = [];

  const binding: GatewayServiceBinding = {
    async fetch(input, init) {
      // Ensure Cloudflare Service Binding `this` receiver is preserved!
      seenReceivers.push(this === binding);
      const req =
        input instanceof Request ? input : new Request(String(input), init);
      seenUrls.push(req.url);
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";

      if (token !== TOKEN_VALID || revoked) {
        return new Response(
          JSON.stringify({
            requestId: "gw-sb-auth-401",
            error: {
              code: "AUTHENTICATION_FAILED",
              message: "Authentication failed.",
              retryable: false,
              source: "gateway",
              usage: { upstreamDispatched: false, requests: 0 },
            },
          }),
          {
            status: 401,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "gw-sb-auth-401",
            },
          },
        );
      }

      if (url.pathname === "/v1/capabilities") {
        capabilitiesCalls++;
        return new Response(
          JSON.stringify(
            makeCapabilities("sb-principal", { allowLlm: options.allowLlm }),
          ),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": `gw-sb-cap-${capabilitiesCalls}`,
            },
          },
        );
      }

      if (
        url.pathname === "/v1/providers/openai-compatible/execute" &&
        req.method === "POST"
      ) {
        expandAttempts++;
        return new Response(
          JSON.stringify({
            requestId: `gw-sb-expand-${expandAttempts}`,
            provider: "openai-compatible",
            operation: "expand",
            data: {
              queries: ["Frontend Engineer", "React TypeScript Engineer"],
              usage: {
                inputTokens: 40,
                outputTokens: 20,
                reportedCost: null,
                estimatedCost: null,
              },
            },
            metadata: { durationMs: 8, quotaUnits: 2 },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": `gw-sb-expand-${expandAttempts}`,
            },
          },
        );
      }

      if (
        url.pathname === "/v1/providers/mock/execute" &&
        req.method === "POST"
      ) {
        searchAttempts++;
        if (options.failFirstSearchWith503 && searchAttempts === 1) {
          return new Response(
            JSON.stringify({
              requestId: "gw-sb-retry-503",
              error: {
                code: "UPSTREAM_UNAVAILABLE",
                message: "Transient upstream outage.",
                retryable: true,
                retryAfterMs: 10,
                source: "upstream",
                provider: "mock",
                usage: { upstreamDispatched: true, requests: 1 },
              },
            }),
            {
              status: 503,
              headers: {
                "Content-Type": "application/json",
                "X-Request-Id": "gw-sb-retry-503",
              },
            },
          );
        }

        if (
          options.quotaLimit !== undefined &&
          usedQuota >= options.quotaLimit
        ) {
          return new Response(
            JSON.stringify({
              requestId: "gw-sb-quota-429",
              error: {
                code: "QUOTA_EXCEEDED",
                message: "Daily quota exceeded.",
                retryable: false,
                retryAfterMs: 3600_000,
                source: "gateway",
                provider: "mock",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "X-Request-Id": "gw-sb-quota-429",
              },
            },
          );
        }
        usedQuota++;

        return new Response(
          JSON.stringify({
            requestId: `gw-sb-exec-${searchAttempts}`,
            provider: "mock",
            operation: "search",
            data: {
              opportunities: [
                {
                  title: "Service Binding Frontend Engineer",
                  language: "en",
                  company: "Cloud Labs",
                  excerpt:
                    "Remote TypeScript role served over Service Binding.",
                  locations: ["Remote"],
                  remoteEligible: true,
                  geoRestrictions: null,
                  employmentTypes: ["full-time"],
                  salary: null,
                  requiredSkills: ["TypeScript"],
                  publishedAt: "2026-12-06T00:00:00Z",
                  updatedAt: null,
                  applicationUrl: `https://jobs.example.com/sb/${searchAttempts}`,
                  visaSponsorship: null,
                  timezones: ["UTC+0"],
                  workingHourOverlap: null,
                  seniority: "senior",
                  fieldStates: { remoteEligible: "confirmed" },
                  sources: [
                    {
                      provider: "mock",
                      url: `https://jobs.example.com/sb/${searchAttempts}`,
                      postingId: `sb-${searchAttempts}`,
                      retrievedAt: "2026-12-07T00:00:00Z",
                      evidence: [
                        {
                          field: "remoteEligible",
                          excerpt: "Remote TypeScript role",
                          status: "confirmed",
                        },
                      ],
                    },
                  ],
                },
              ],
              nextCursor: null,
              errors: [],
              usage: {
                requests: 1,
                retries: 0,
                modelInvocations: 0,
                inputTokens: null,
                outputTokens: null,
                reportedCost: null,
                estimatedCost: null,
              },
            },
            metadata: { durationMs: 5, quotaUnits: 1 },
          }),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": `gw-sb-exec-${searchAttempts}`,
            },
          },
        );
      }

      return new Response("Not found", { status: 404 });
    },
  };

  return {
    binding,
    revoke() {
      revoked = true;
    },
    get counts() {
      return {
        capabilitiesCalls,
        searchAttempts,
        expandAttempts,
      };
    },
    seenUrls,
    seenReceivers,
  };
}

export function makeBindings(
  overrides: Partial<McpWorkerBindings> = {},
): McpWorkerBindings {
  return {
    ...env,
    MCP_ENV: "production",
    MCP_GATEWAY_TRANSPORT: "service-binding",
    MCP_GATEWAY_URL: "https://gateway.example.com",
    MCP_GATEWAY_ALLOW_INSECURE_LOCAL: "false",
    MCP_ALLOWED_ORIGINS: "",
    RL_MCP_PREAUTH: createMemoryLimiter(300),
    RL_MCP_UNAUTHENTICATED: createMemoryLimiter(30),
    RL_MCP_PRINCIPAL: createMemoryLimiter(60),
    ...overrides,
  };
}
