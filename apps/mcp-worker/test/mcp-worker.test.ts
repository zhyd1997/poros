import { env } from "cloudflare:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";

const TOKEN_A = "pgw_worker_principal_a_token_0123456789";
const TOKEN_B = "pgw_worker_principal_b_token_9876543210";
const EXPIRED_TOKEN = "pgw_worker_expired_token_0000000000";
const REVOKED_TOKEN = "pgw_worker_revoked_token_1111111111";

function createFakeGateway(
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

function createMemoryLimiter(limit: number) {
  const buckets = new Map<string, number>();
  return {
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

function createWorkerClient(params: {
  app: ReturnType<typeof createMcpWorkerApp>;
  bindings: McpWorkerBindings;
  token: string;
  negotiationMode?: "legacy" | "auto";
  origin?: string;
}) {
  const customFetch: typeof fetch = async (input, init) => {
    const req =
      input instanceof Request ? input : new Request(String(input), init);
    const headers = new Headers(req.headers);
    headers.set("Authorization", `Bearer ${params.token}`);
    if (params.origin) headers.set("Origin", params.origin);
    const wrapped = new Request(req, { headers });
    return params.app.fetch(wrapped, params.bindings);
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

describe("apps/mcp-worker Streamable HTTP MCP server", () => {
  it("serves /health publicly and supports 2025 & 2026 MCP clients over Streamable HTTP with zero upstream dispatch on discovery/validation", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: (entry) => logs.push(entry),
    });
    const bindings = workerBindings();

    const health = await app.fetch(
      new Request("https://mcp.poros.test/health"),
      bindings,
    );
    expect(health.status).toBe(200);
    const healthBody = (await health.json()) as Record<string, unknown>;
    expect(healthBody).toMatchObject({
      status: "ok",
      service: "poros-mcp",
      version: "0.4.2",
      appVersion: "0.4.2",
      contractVersion: "1.2.0",
    });
    if (healthBody.workerVersionId !== undefined) {
      expect(typeof healthBody.workerVersionId).toBe("string");
    }

    for (const mode of ["legacy", "auto"] as const) {
      const { client, transport } = createWorkerClient({
        app,
        bindings,
        token: TOKEN_A,
        negotiationMode: mode,
      });
      try {
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name).sort()).toEqual([
          "poros_get_capabilities",
          "poros_list_providers",
          "poros_search",
          "poros_validate_request",
        ]);

        const caps = await client.callTool({
          name: "poros_get_capabilities",
          arguments: {},
        });
        expect(caps.isError).not.toBe(true);
        expect(
          (caps.structuredContent as { executionMode: string }).executionMode,
        ).toBe("gateway");

        const listed = await client.callTool({
          name: "poros_list_providers",
          arguments: {},
        });
        expect(listed.isError).not.toBe(true);
        const listedData = listed.structuredContent as {
          principalId: string;
          providers: { id: string; status: string }[];
        };
        expect(listedData.principalId).toBe("principal-alpha");
        expect(listedData.providers.find((p) => p.id === "exa")?.status).toBe(
          "available",
        );
        expect(listedData.providers.find((p) => p.id === "jobo")?.status).toBe(
          "unauthorized",
        );

        const validation = await client.callTool({
          name: "poros_validate_request",
          arguments: {
            query: "Frontend",
            providers: ["exa"],
            providerOptions: {
              exa: {
                scopeStrategy: "per-scope",
                scopes: ["ats", "career-sites", "job-boards", "community"],
              },
            },
            execution: { requestBudget: 2 },
          },
        });
        expect(validation.isError).not.toBe(true);
        const valData = validation.structuredContent as {
          valid: boolean;
          validationScope: { local: boolean; gateway: boolean };
          issues: { code: string }[];
        };
        expect(valData.valid).toBe(true);
        expect(valData.validationScope).toEqual({ local: true, gateway: true });
        expect(
          valData.issues.some((i) => i.code === "scope-budget-shortfall"),
        ).toBe(true);

        // Zero upstream executions for initialize, tools/list, capabilities, list_providers, validate_request!
        expect(gateway.counts.execute).toBe(0);
      } finally {
        await client.close();
      }
    }

    // Ensure Bearer token never appeared in structured logs.
    expect(JSON.stringify(logs)).not.toContain(TOKEN_A);
  });

  it("enforces authentication (missing/invalid/expired/revoked), Origin header, query param hygiene, media type, methods, body bounds, and fail-closed rate limits", async () => {
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: () => {},
    });
    const bindings = workerBindings({ MCP_MAX_REQUEST_BODY_BYTES: "2048" });

    // 1. Disallowed browser Origin -> 403
    const badOrigin = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Origin: "https://evil.example.net",
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      bindings,
    );
    expect(badOrigin.status).toBe(403);

    // 2. Credential in query parameter -> 400
    const queryCred = await app.fetch(
      new Request(`https://mcp.poros.test/mcp?token=${TOKEN_A}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
      bindings,
    );
    expect(queryCred.status).toBe(400);

    // 3. Missing / malformed / invalid / expired / revoked Bearer tokens -> 401
    for (const authHeader of [
      null,
      "Basic dXNlcjpwYXNz",
      "Bearer short",
      `Bearer ${EXPIRED_TOKEN}`,
      `Bearer ${REVOKED_TOKEN}`,
      "Bearer pgw_unknown_token_1234567890",
    ]) {
      const headers = new Headers({ "Content-Type": "application/json" });
      if (authHeader) headers.set("Authorization", authHeader);
      const res = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "POST",
          headers,
          body: "{}",
        }),
        bindings,
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain("Bearer");
    }

    // 4. GET and DELETE on stateless /mcp -> 405
    for (const method of ["GET", "DELETE"]) {
      const res = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method,
          headers: { Authorization: `Bearer ${TOKEN_A}` },
        }),
        bindings,
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    }

    // 5. Wrong Content-Type -> 415
    const wrongCt = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "text/plain",
        },
        body: "hello",
      }),
      bindings,
    );
    expect(wrongCt.status).toBe(415);

    // 6. Oversized body -> 413
    const oversized = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pad: "x".repeat(4096) }),
      }),
      bindings,
    );
    expect(oversized.status).toBe(413);

    // 7. Missing rate-limit binding fails closed with 500
    const missingRl = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      workerBindings({ RL_MCP_PREAUTH: undefined }),
    );
    expect(missingRl.status).toBe(500);

    // 8. Exhausting principal rate limit -> 429 with Retry-After
    const tightBindings = workerBindings({
      RL_MCP_PRINCIPAL: createMemoryLimiter(1),
    });
    const first = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "text/plain",
        },
        body: "x",
      }),
      tightBindings,
    );
    expect(first.status).toBe(415);
    const second = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "text/plain",
        },
        body: "x",
      }),
      tightBindings,
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    expect(gateway.counts.execute).toBe(0);
  });

  it("isolates concurrent principals, enforces principal authz, quota exhaustion, excessive limits, and partial execution", async () => {
    const gateway = createFakeGateway({ quotaPerPrincipal: 1 });
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: () => {},
    });
    const bindings = workerBindings();

    const a = createWorkerClient({
      app,
      bindings,
      token: TOKEN_A,
      origin: "https://allowed.example.com",
    });
    const b = createWorkerClient({ app, bindings, token: TOKEN_B });

    try {
      await Promise.all([
        a.client.connect(a.transport),
        b.client.connect(b.transport),
      ]);

      // Concurrent search calls under different principals stay completely isolated
      const [resA, resB] = await Promise.all([
        a.client.callTool({
          name: "poros_search",
          arguments: { query: "Frontend", providers: ["exa"] },
        }),
        b.client.callTool({
          name: "poros_search",
          arguments: { query: "Frontend", providers: ["mock"] },
        }),
      ]);

      expect(resA.isError).not.toBe(true);
      expect(resB.isError).not.toBe(true);
      const dataA = resA.structuredContent as {
        opportunities: { job: { title: string } }[];
        metadata: { status: string };
      };
      const dataB = resB.structuredContent as {
        opportunities: { job: { title: string } }[];
        metadata: { status: string };
      };
      expect(dataA.opportunities[0]?.job.title).toContain("principal-alpha");
      expect(dataB.opportunities[0]?.job.title).toContain("principal-beta");

      // Principal B attempting unauthorized 'exa' fails with unauthorized error
      const unauthSearch = await b.client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["exa"] },
      });
      expect(unauthSearch.isError).not.toBe(true);
      const unauthData = unauthSearch.structuredContent as {
        metadata: { status: string };
        errors: { provider: string; code: string }[];
      };
      expect(unauthData.metadata.status).toBe("failed");
      expect(unauthData.errors[0]?.code).toBe("unauthorized");

      // Principal A second call hits daily quota (limit = 1)
      const quotaHit = await a.client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      const quotaData = quotaHit.structuredContent as {
        metadata: { status: string };
        errors: { code: string }[];
      };
      expect(quotaData.metadata.status).toBe("failed");
      expect(quotaData.errors[0]?.code).toBe("rate-limited");

      // Excessive execution budget rejected before hitting Gateway
      const excessive = await a.client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { requestBudget: 50 },
        },
      });
      expect(excessive.isError).toBe(true);
      expect(
        JSON.parse(
          (excessive.content as { type: string; text: string }[])[0]!.text,
        ).error.code,
      ).toBe("LIMIT_EXCEEDED");
    } finally {
      await Promise.all([a.client.close(), b.client.close()]);
    }
  });
});
