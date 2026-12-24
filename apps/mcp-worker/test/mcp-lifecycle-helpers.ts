import { env } from "cloudflare:test";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import type { McpWorkerBindings } from "../src/types.js";

export const TOKEN_A = "pgw_lifecycle_principal_a_token_123456";
export const TOKEN_B = "pgw_lifecycle_principal_b_token_987654";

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

export function makeCapabilities(principalId: string): CapabilitiesResponse {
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
    ],
    limits: {
      maxRequestBodyBytes: 65536,
      maxResponseBodyBytes: 2097152,
      maxPageSize: 50,
      maxTimeoutMs: 10000,
    },
  };
}

export function createGatewayMock(
  options: {
    capabilitiesDelayMs?: number;
    executeDelayMs?: number;
    opportunitiesCount?: number;
    onExecuteStart?: (principalId: string) => void;
    onExecuteAborted?: (principalId: string) => void;
  } = {},
) {
  const tokens = new Map([
    [TOKEN_A, "principal-a"],
    [TOKEN_B, "principal-b"],
  ]);
  const counts = { capabilities: 0, execute: 0 };

  const waitWithAbort = (
    ms: number,
    signal: AbortSignal,
    onAbort?: () => void,
  ) =>
    new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        onAbort?.();
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const handleAbort = () => {
        clearTimeout(timer);
        onAbort?.();
        reject(new DOMException("Aborted", "AbortError"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", handleAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", handleAbort, { once: true });
    });

  const fetchImpl: typeof fetch = async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    const principalId = tokens.get(token);

    if (!principalId) {
      return new Response(
        JSON.stringify({
          requestId: "gw-unauth",
          error: {
            code: "AUTHENTICATION_FAILED",
            message: "Invalid token.",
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
      if (options.capabilitiesDelayMs) {
        await waitWithAbort(options.capabilitiesDelayMs, req.signal);
      }
      return new Response(JSON.stringify(makeCapabilities(principalId)), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.pathname === "/v1/providers/mock/execute") {
      counts.execute++;
      options.onExecuteStart?.(principalId);
      if (options.executeDelayMs) {
        await waitWithAbort(options.executeDelayMs, req.signal, () =>
          options.onExecuteAborted?.(principalId),
        );
      }
      const n = options.opportunitiesCount ?? 1;
      const opportunities = Array.from({ length: n }, (_, i) => ({
        title: `${principalId} 高级前端工程师 #${i + 1}`,
        language: "zh",
        company: "Synthetic Labs",
        excerpt: "远程全栈 TypeScript/React 岗位。".repeat(n > 1 ? 15 : 1),
        locations: ["Remote"],
        remoteEligible: true,
        geoRestrictions: null,
        employmentTypes: ["full-time"],
        salary: null,
        requiredSkills: ["TypeScript", "React"],
        publishedAt: "2026-12-05T12:00:00Z",
        updatedAt: null,
        applicationUrl: `https://jobs.example.com/${principalId}/${i + 1}`,
        visaSponsorship: null,
        timezones: ["UTC+8"],
        workingHourOverlap: null,
        seniority: "senior",
        fieldStates: { remoteEligible: "confirmed" },
        sources: [
          {
            provider: "mock",
            url: `https://jobs.example.com/${principalId}/${i + 1}`,
            postingId: `${principalId}-${i + 1}`,
            retrievedAt: "2026-12-06T00:00:00Z",
            evidence: [
              {
                field: "remoteEligible",
                excerpt: "远程办公",
                status: "confirmed",
              },
            ],
          },
        ],
      }));

      return new Response(
        JSON.stringify({
          requestId: `gw-exec-${counts.execute}`,
          provider: "mock",
          operation: "search",
          data: {
            opportunities,
            nextCursor: null,
            errors: [],
            usage: {
              requests: 1,
              retries: 0,
              modelInvocations: 0,
              inputTokens: null,
              outputTokens: null,
              reportedCost: { amount: 0.01, currency: "USD" },
              estimatedCost: null,
            },
          },
          metadata: { durationMs: 10, quotaUnits: 1 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("Not found", { status: 404 });
  };

  return { fetchImpl, counts };
}
