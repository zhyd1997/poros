import { env } from "cloudflare:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";

const TOKEN_ACTIVE = "pgw_sec_active_principal_token_0123456";

function createMemoryLimiter(limit: number) {
  const buckets = new Map<string, number>();
  return {
    buckets,
    async limit({ key }: { key: string }) {
      const next = (buckets.get(key) ?? 0) + 1;
      buckets.set(key, next);
      return { success: next <= limit };
    },
  };
}

function workerBindings(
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

describe("apps/mcp-worker P2 auth, rate-limit, revocation, and sanitized logging", () => {
  it("performs zero redundant /v1/capabilities calls per authenticated MCP request and immediately enforces revocation without cross-request caching", async () => {
    let revoked = false;
    let capabilitiesCalls = 0;
    let executeCalls = 0;

    const gatewayFetch: typeof fetch = async (input, init) => {
      const req =
        input instanceof Request ? input : new Request(String(input), init);
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${TOKEN_ACTIVE}` || revoked) {
        return new Response(
          JSON.stringify({
            requestId: "gw-revoked",
            error: {
              code: "AUTHENTICATION_FAILED",
              message: "Revoked credential.",
              retryable: false,
              source: "gateway",
              usage: { upstreamDispatched: false, requests: 0 },
            },
          }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.pathname === "/v1/capabilities") {
        capabilitiesCalls++;
        const caps: CapabilitiesResponse = {
          apiVersion: "v1",
          principalId: "principal-revokable",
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
        return new Response(JSON.stringify(caps), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      executeCalls++;
      return new Response("Not found", { status: 404 });
    };

    const app = createMcpWorkerApp({ gatewayFetch, logSink: () => {} });
    const bindings = workerBindings();

    const transport = new StreamableHTTPClientTransport(
      new URL("https://mcp.poros.test/mcp"),
      {
        fetch: async (input, init) => {
          const r =
            input instanceof Request ? input : new Request(String(input), init);
          const h = new Headers(r.headers);
          h.set("Authorization", `Bearer ${TOKEN_ACTIVE}`);
          return app.fetch(new Request(r, { headers: h }), bindings);
        },
      },
    );
    const client = new Client(
      { name: "revocation-client", version: "0.3.0" },
      { versionNegotiation: { mode: "auto" } },
    );

    try {
      await client.connect(transport);
      const beforeList = capabilitiesCalls;
      await client.callTool({ name: "poros_list_providers", arguments: {} });
      // Exactly 1 /v1/capabilities call for auth — ZERO redundant second call inside listProviders!
      expect(capabilitiesCalls - beforeList).toBe(1);

      const beforeValidate = capabilitiesCalls;
      await client.callTool({
        name: "poros_validate_request",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      // Exactly 1 /v1/capabilities call for auth — ZERO redundant second call inside validateRequest!
      expect(capabilitiesCalls - beforeValidate).toBe(1);

      // Immediately revoke token -> very next request MUST be rejected with 401
      revoked = true;
      const postRevoke = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN_ACTIVE}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        }),
        bindings,
      );
      expect(postRevoke.status).toBe(401);
      expect(executeCalls).toBe(0);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it("ignores spoofable forwarded headers for rate limits, fails closed on throwing bindings (503), preserves Gateway 429 Retry-After, and never logs raw unknown paths", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const secretInPath = "pgw_leaked_in_unknown_route_path_99999";

    const gateway429Fetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          requestId: "gw-429",
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: "Gateway principal rate limit exceeded.",
            retryable: true,
            retryAfterMs: 45_000,
            source: "gateway",
            usage: { upstreamDispatched: false, requests: 0 },
          },
        }),
        {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "Retry-After": "45",
          },
        },
      );

    const app = createMcpWorkerApp({
      gatewayFetch: gateway429Fetch,
      logSink: (entry) => logs.push(entry),
    });

    // 1. Spoofed X-Forwarded-For / X-Real-IP / Forwarded cannot escape shared unauthenticated bucket
    const unauthLimiter = createMemoryLimiter(1);
    const bindings = workerBindings({ RL_MCP_UNAUTHENTICATED: unauthLimiter });

    const r1 = await app.fetch(
      new Request(`https://mcp.poros.test/unknown/${secretInPath}`, {
        method: "GET",
        headers: {
          "X-Forwarded-For": "1.1.1.1",
          "X-Real-IP": "1.1.1.1",
          Forwarded: "for=1.1.1.1",
          "True-Client-IP": "1.1.1.1",
        },
      }),
      bindings,
    );
    expect(r1.status).toBe(404);

    const r2 = await app.fetch(
      new Request("https://mcp.poros.test/other-unknown", {
        method: "GET",
        headers: {
          "X-Forwarded-For": "2.2.2.2",
          "X-Real-IP": "2.2.2.2",
          Forwarded: "for=2.2.2.2",
          "True-Client-IP": "2.2.2.2",
        },
      }),
      bindings,
    );
    expect(r2.status).toBe(429);
    expect(unauthLimiter.buckets.size).toBe(1);
    expect(unauthLimiter.buckets.has("unauth:unknown-caller")).toBe(true);

    // 2. Sanitized logging: arbitrary unknown path containing secret MUST NOT appear in logs!
    const serializedLogs = JSON.stringify(logs);
    expect(serializedLogs).not.toContain(secretInPath);
    expect(logs.some((l) => l.route === "unknown")).toBe(true);

    // 3. Gateway 429 on GET /mcp preserves 429 + Retry-After and does NOT charge unauthenticated bucket
    const freshUnauth = createMemoryLimiter(1);
    const gw429Res = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "GET",
        headers: { Authorization: `Bearer ${TOKEN_ACTIVE}` },
      }),
      workerBindings({ RL_MCP_UNAUTHENTICATED: freshUnauth }),
    );
    expect(gw429Res.status).toBe(429);
    expect(gw429Res.headers.get("retry-after")).toBe("45");
    expect(freshUnauth.buckets.size).toBe(0);

    // 4. Throwing rate-limit binding fails closed with 503 SERVICE_UNAVAILABLE
    const throwingBindings = workerBindings({
      RL_MCP_PREAUTH: {
        async limit() {
          throw new Error("Rate limit backend error");
        },
      },
    });
    const rlFail = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_ACTIVE}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      throwingBindings,
    );
    expect(rlFail.status).toBe(503);
    expect(
      ((await rlFail.json()) as { error: { code: string } }).error.code,
    ).toBe("SERVICE_UNAVAILABLE");
  });
});
