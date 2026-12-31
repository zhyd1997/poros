import { env } from "cloudflare:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings } from "../src/types.js";

export const TOKEN_A = "pgw_worker_principal_a_token_0123456789";
export const TOKEN_B = "pgw_worker_principal_b_token_9876543210";
export const EXPIRED_TOKEN = "pgw_worker_expired_token_0000000000";
export const REVOKED_TOKEN = "pgw_worker_revoked_token_1111111111";

export function createFakeGateway(
  options: {
    quotaPerPrincipal?: number;
    delayExecuteMs?: number;
    onExecute?: (
      providerId: string,
      principalId: string,
      body: unknown,
    ) => Response | undefined;
  } = {},
) {
  const counts = {
    capabilities: 0,
    execute: 0,
    byPrincipal: new Map<string, number>(),
  };

  const principals = new Map<
    string,
    {
      id: string;
      status: "active" | "expired" | "revoked";
      allowedProviders: string[];
    }
  >([
    [
      TOKEN_A,
      {
        id: "principal-alpha",
        status: "active",
        allowedProviders: ["mock", "exa"],
      },
    ],
    [
      TOKEN_B,
      { id: "principal-beta", status: "active", allowedProviders: ["mock"] },
    ],
    [
      EXPIRED_TOKEN,
      {
        id: "principal-expired",
        status: "expired",
        allowedProviders: ["mock"],
      },
    ],
    [
      REVOKED_TOKEN,
      {
        id: "principal-revoked",
        status: "revoked",
        allowedProviders: ["mock"],
      },
    ],
  ]);

  const fetchImpl: typeof fetch = async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const principal = principals.get(token);

    if (!principal || principal.status !== "active") {
      return new Response(
        JSON.stringify({
          requestId: "gw-auth-err",
          error: {
            code: "AUTHENTICATION_FAILED",
            message: "Authentication failed.",
            retryable: false,
            source: "gateway",
            usage: { upstreamDispatched: false, requests: 0 },
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.pathname === "/v1/capabilities") {
      counts.capabilities++;
      const payload: CapabilitiesResponse = {
        apiVersion: "v1",
        principalId: principal.id,
        providers: principal.allowedProviders.map((id) =>
          id === "mock"
            ? {
                id: "mock",
                category: "fixture",
                operations: ["search"],
                capabilities: { pagination: true, filters: [] },
                available: true,
                requiresConfig: false,
                fixture: true,
                quotaUnits: { search: 1 },
              }
            : {
                id: "exa",
                category: "web-search",
                operations: ["search"],
                capabilities: {
                  pagination: false,
                  filters: ["publishedFrom", "publishedUntil"],
                },
                available: true,
                requiresConfig: false,
                fixture: false,
                quotaUnits: { search: 1 },
              },
        ),
        limits: {
          maxRequestBodyBytes: 65536,
          maxResponseBodyBytes: 2097152,
          maxPageSize: 50,
          maxTimeoutMs: 10000,
        },
      };
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    const match = /^\/v1\/providers\/([a-z0-9-]+)\/execute$/.exec(url.pathname);
    if (match && req.method === "POST") {
      const providerId = match[1]!;
      counts.execute++;
      const body = await req.json();

      if (!principal.allowedProviders.includes(providerId)) {
        return new Response(
          JSON.stringify({
            requestId: "gw-authz-err",
            error: {
              code: "AUTHORIZATION_FAILED",
              message: "Principal is not authorized for this provider.",
              retryable: false,
              source: "gateway",
              provider: providerId,
              usage: { upstreamDispatched: false, requests: 0 },
            },
          }),
          { status: 403, headers: { "Content-Type": "application/json" } },
        );
      }

      const used = counts.byPrincipal.get(principal.id) ?? 0;
      if (
        options.quotaPerPrincipal !== undefined &&
        used >= options.quotaPerPrincipal
      ) {
        return new Response(
          JSON.stringify({
            requestId: "gw-quota-err",
            error: {
              code: "QUOTA_EXCEEDED",
              message: "Daily execution quota exceeded.",
              retryable: false,
              retryAfterMs: 3600_000,
              source: "gateway",
              provider: providerId,
              usage: { upstreamDispatched: false, requests: 0 },
            },
          }),
          { status: 429, headers: { "Content-Type": "application/json" } },
        );
      }
      counts.byPrincipal.set(principal.id, used + 1);

      if (options.delayExecuteMs) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, options.delayExecuteMs);
          req.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }

      const custom = options.onExecute?.(providerId, principal.id, body);
      if (custom) return custom;

      const retrievedAt = "2026-12-06T00:00:00Z";
      return new Response(
        JSON.stringify({
          requestId: `gw-exec-${counts.execute}`,
          provider: providerId,
          operation: "search",
          data: {
            opportunities: [
              {
                title: `${principal.id} Senior Frontend Engineer (${providerId})`,
                language: "en",
                company: "Synthetic Labs",
                excerpt: "Remote TypeScript and React role.",
                locations: ["Remote"],
                remoteEligible: true,
                geoRestrictions: null,
                employmentTypes: ["full-time"],
                salary: null,
                requiredSkills: ["TypeScript", "React"],
                publishedAt: "2026-12-05T12:00:00Z",
                updatedAt: null,
                applicationUrl: `https://jobs.example.com/${providerId}/${principal.id}/1`,
                visaSponsorship: null,
                timezones: ["UTC+0"],
                workingHourOverlap: null,
                seniority: "senior",
                fieldStates: {
                  remoteEligible: "confirmed",
                  candidateClassification: "confirmed",
                },
                sources: [
                  {
                    provider: providerId,
                    url: `https://jobs.example.com/${providerId}/${principal.id}/1`,
                    postingId: `${providerId}-1`,
                    retrievedAt,
                    evidence: [
                      {
                        field: "remoteEligible",
                        excerpt: "Remote TypeScript and React role.",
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
          metadata: {
            durationMs: 12,
            quotaUnits: 1,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("Not found", { status: 404 });
  };

  return { fetchImpl, counts };
}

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

export function workerBindings(
  overrides: Partial<McpWorkerBindings> = {},
): McpWorkerBindings {
  return {
    ...env,
    MCP_ENV: "local",
    MCP_GATEWAY_URL: "http://127.0.0.1:8787",
    MCP_GATEWAY_ALLOW_INSECURE_LOCAL: "true",
    MCP_ALLOWED_ORIGINS: "https://allowed.example.com",
    RL_MCP_PREAUTH: createMemoryLimiter(300),
    RL_MCP_UNAUTHENTICATED: createMemoryLimiter(30),
    RL_MCP_PRINCIPAL: createMemoryLimiter(60),
    ...overrides,
  };
}

export function createWorkerClient(params: {
  app: ReturnType<typeof createMcpWorkerApp>;
  bindings: McpWorkerBindings;
  token: string;
  negotiationMode?: "legacy" | "auto";
  origin?: string;
  captureSearchHttp?: (entry: {
    status: number;
    requestId: string | null;
  }) => void;
}) {
  const customFetch: typeof fetch = async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const headers = new Headers(req.headers);
    headers.set("Authorization", `Bearer ${params.token}`);
    if (params.origin) headers.set("Origin", params.origin);
    const cloned = params.captureSearchHttp ? req.clone() : undefined;
    const wrapped = new Request(req, { headers });
    const response = await params.app.fetch(wrapped, params.bindings);
    if (params.captureSearchHttp && cloned) {
      const payload = await cloned.text();
      if (payload.includes('"poros_search"')) {
        params.captureSearchHttp({
          status: response.status,
          requestId: response.headers.get("X-Request-Id"),
        });
      }
    }
    return response;
  };

  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.poros.test/mcp"),
    { fetch: customFetch },
  );
  const client = new Client(
    { name: "vitest-mcp-client", version: "0.3.0" },
    params.negotiationMode === "auto"
      ? { versionNegotiation: { mode: "auto" } }
      : undefined,
  );
  return { client, transport };
}
