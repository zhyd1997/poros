import { env } from "cloudflare:test";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import { loadMcpWorkerConfig } from "../src/config.js";
import { SERVICE_BINDING_INTERNAL_ORIGIN } from "../src/transport.js";
import type {
  GatewayServiceBinding,
  McpWorkerBindings,
  McpWorkerLogEntry,
} from "../src/types.js";

const TOKEN_VALID = "pgw_v032_valid_principal_token_0123456789";
const TOKEN_EXPIRED = "pgw_v032_expired_principal_token_0000000000";
const TOKEN_REVOKED = "pgw_v032_revoked_principal_token_1111111111";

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

function makeCapabilities(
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

function createServiceBindingGateway(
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

function makeBindings(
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

describe("apps/mcp-worker v0.3.2 Service Binding transport and sanitized diagnostics", () => {
  it("routes auth, discovery, validation, provider search, retries, and optional LLM expansion over Service Binding without calling HTTP fetch", async () => {
    const logs: McpWorkerLogEntry[] = [];
    let httpFetchCalls = 0;
    const httpFetchTrap: typeof fetch = async () => {
      httpFetchCalls++;
      throw new Error("HTTP fetch MUST NOT be invoked in service-binding mode");
    };

    const sb = createServiceBindingGateway({
      allowLlm: true,
      failFirstSearchWith503: true,
      quotaLimit: 2,
    });

    const app = createMcpWorkerApp({
      gatewayFetch: httpFetchTrap,
      logSink: (entry) => logs.push(entry),
    });

    // Notice MCP_GATEWAY_URL can even be omitted in service-binding mode.
    const bindings = makeBindings({
      MCP_GATEWAY_URL: "",
      GATEWAY: sb.binding,
    });

    const transport = new StreamableHTTPClientTransport(
      new URL("https://mcp.poros.test/mcp"),
      {
        fetch: async (input, init) => {
          const req =
            input instanceof Request ? input : new Request(String(input), init);
          const headers = new Headers(req.headers);
          headers.set("Authorization", `Bearer ${TOKEN_VALID}`);
          // Untrusted caller header attempting to override transport MUST be ignored.
          headers.set("X-MCP-Gateway-Transport", "http");
          headers.set("X-Gateway-Transport", "direct");
          return app.fetch(new Request(req, { headers }), bindings);
        },
      },
    );

    const client = new Client(
      { name: "sb-test-client", version: "0.3.2" },
      { versionNegotiation: { mode: "auto" } },
    );

    try {
      await client.connect(transport);

      // 1. poros_list_providers reuses auth capabilities (1 /v1/capabilities call total)
      const beforeList = sb.counts.capabilitiesCalls;
      const listRes = await client.callTool({
        name: "poros_list_providers",
        arguments: {},
      });
      expect(listRes.isError, JSON.stringify(listRes)).not.toBe(true);
      expect(sb.counts.capabilitiesCalls - beforeList).toBe(1);

      // 2. poros_validate_request reuses auth capabilities
      const beforeValidate = sb.counts.capabilitiesCalls;
      const validateRes = await client.callTool({
        name: "poros_validate_request",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      expect(validateRes.isError, JSON.stringify(validateRes)).not.toBe(true);
      expect((validateRes.structuredContent as { valid: boolean }).valid).toBe(
        true,
      );
      expect(sb.counts.capabilitiesCalls - beforeValidate).toBe(1);

      // 3. poros_search with LLM expansion + retryable 503 all route over Service Binding
      const searchRes = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
          execution: { retries: 1, requestBudget: 3, totalRequestBudget: 3 },
        },
      });
      expect(searchRes.isError, JSON.stringify(searchRes)).not.toBe(true);
      const searchData = searchRes.structuredContent as {
        opportunities: { job: { title: string } }[];
        metadata: { status: string };
      };
      expect(searchData.opportunities.length).toBeGreaterThan(0);
      expect(searchData.opportunities[0]?.job.title).toContain(
        "Service Binding",
      );

      // Verify auth + expand + retry + search ALL ran through GATEWAY Service Binding
      expect(httpFetchCalls).toBe(0);
      expect(sb.counts.expandAttempts).toBe(1);
      expect(sb.counts.searchAttempts).toBeGreaterThanOrEqual(2);
      expect(sb.seenReceivers.every(Boolean)).toBe(true);
      expect(
        sb.seenUrls.every((u) => u.startsWith(SERVICE_BINDING_INTERNAL_ORIGIN)),
      ).toBe(true);

      // Verify structured completion logs record service-binding transport & gatewayRequestId
      const completedLogs = logs.filter(
        (l) => l.event === "mcp.request.completed",
      );
      expect(completedLogs.length).toBeGreaterThan(0);
      expect(
        completedLogs.every(
          (l) =>
            l.transport === "service-binding" &&
            typeof l.gatewayRequestId === "string" &&
            l.gatewayRequestId.startsWith("gw-sb-cap-"),
        ),
      ).toBe(true);
      expect(JSON.stringify(logs)).not.toContain(TOKEN_VALID);

      // 4. Invalid, expired, and revoked tokens rejected under Service Binding
      for (const badToken of [
        TOKEN_EXPIRED,
        TOKEN_REVOKED,
        "pgw_v032_unknown_token_9999999999",
      ]) {
        const badRes = await app.fetch(
          new Request("https://mcp.poros.test/mcp", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${badToken}`,
              "Content-Type": "application/json",
            },
            body: "{}",
          }),
          bindings,
        );
        expect(badRes.status).toBe(401);
      }

      // Immediate revocation enforced under Service Binding
      sb.revoke();
      const postRevoke = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN_VALID}`,
            "Content-Type": "application/json",
          },
          body: "{}",
        }),
        bindings,
      );
      expect(postRevoke.status).toBe(401);
    } finally {
      await client.close().catch(() => {});
    }
  });

  it("fails closed when Service Binding is missing or invalid with zero silent HTTP or Direct fallback", async () => {
    const logs: McpWorkerLogEntry[] = [];
    let httpFetchCalls = 0;
    const app = createMcpWorkerApp({
      gatewayFetch: async () => {
        httpFetchCalls++;
        return new Response("should never be called", { status: 200 });
      },
      logSink: (entry) => logs.push(entry),
    });

    // 1. Missing GATEWAY binding fails closed with 503 GATEWAY_UNAVAILABLE & failureKind="service_binding_missing"
    const missingBindings = makeBindings({
      MCP_GATEWAY_TRANSPORT: "service-binding",
      MCP_GATEWAY_URL: "https://gateway.example.com",
      GATEWAY: undefined,
    });
    const missingRes = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_VALID}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      missingBindings,
    );
    expect(missingRes.status).toBe(503);
    const missingBody = (await missingRes.json()) as {
      error: { code: string; message: string };
    };
    expect(missingBody.error.code).toBe("GATEWAY_UNAVAILABLE");
    expect(httpFetchCalls).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "mcp.auth.gateway_unavailable",
      transport: "service-binding",
      failureKind: "service_binding_missing",
      status: 503,
      errorCode: "GATEWAY_UNAVAILABLE",
    });
    expect(logs[0]?.upstreamStatus).toBeUndefined();
    expect(logs[0]?.gatewayRequestId).toBeUndefined();

    // 2. Invalid GATEWAY binding (missing .fetch) fails closed with failureKind="service_binding_invalid"
    logs.length = 0;
    const invalidBindings = makeBindings({
      MCP_GATEWAY_TRANSPORT: "service-binding",
      GATEWAY: {} as unknown as GatewayServiceBinding,
    });
    const invalidRes = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_VALID}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      invalidBindings,
    );
    expect(invalidRes.status).toBe(503);
    expect(httpFetchCalls).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      event: "mcp.auth.gateway_unavailable",
      transport: "service-binding",
      failureKind: "service_binding_invalid",
      status: 503,
    });
    expect(logs[0]?.upstreamStatus).toBeUndefined();

    // 3. Invalid MCP_GATEWAY_TRANSPORT value fails closed at config validation
    expect(() =>
      loadMcpWorkerConfig(makeBindings({ MCP_GATEWAY_TRANSPORT: "direct" })),
    ).toThrow(/MCP_GATEWAY_TRANSPORT/);

    logs.length = 0;
    const badTransportRes = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_VALID}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      makeBindings({ MCP_GATEWAY_TRANSPORT: "direct" }),
    );
    expect(badTransportRes.status).toBe(500);
    expect(logs).toHaveLength(1);
    expect(logs[0]?.event).toBe("mcp.config.invalid");
  });

  it("preserves backward-compatible HTTP transport when MCP_GATEWAY_TRANSPORT is unset or 'http'", async () => {
    const logs: McpWorkerLogEntry[] = [];
    const seenUrls: string[] = [];
    const httpFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify(makeCapabilities("http-principal")), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Request-Id": "gw-http-cap-1",
        },
      });
    };

    const app = createMcpWorkerApp({
      gatewayFetch: httpFetch,
      logSink: (entry) => logs.push(entry),
    });

    for (const rawTransport of [undefined, "http"]) {
      const bindings = makeBindings({
        MCP_GATEWAY_TRANSPORT: rawTransport,
        MCP_GATEWAY_URL: "https://gateway.example.com",
        GATEWAY: undefined,
      });
      const res = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "GET",
          headers: { Authorization: `Bearer ${TOKEN_VALID}` },
        }),
        bindings,
      );
      expect(res.status).toBe(405);
    }

    expect(seenUrls).toEqual([
      "https://gateway.example.com/v1/capabilities",
      "https://gateway.example.com/v1/capabilities",
    ]);
    expect(
      logs.every(
        (l) => l.transport === "http" && l.gatewayRequestId === "gw-http-cap-1",
      ),
    ).toBe(true);
  });

  it("emits single sanitized diagnostic log per failure category without leaking secrets, bodies, or fabricated upstream statuses", async () => {
    const secretInBody = "super-sensitive-upstream-body-leak-" + TOKEN_VALID;

    const scenarios: {
      name: string;
      fetchImpl: typeof fetch;
      expectedStatus: number;
      expectedCode: string;
      expectedEvent: string | readonly string[];
      expectedFailureKind: string;
      expectedUpstreamStatus: number | undefined;
      expectedGatewayRequestId: string | undefined;
      requestDeadlineMs?: number;
      cancelAfterMs?: number;
    }[] = [
      {
        name: "transport/network error",
        fetchImpl: async () => {
          throw new TypeError(`connect ECONNREFUSED ${secretInBody}`);
        },
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "transport_error",
        expectedUpstreamStatus: undefined,
        expectedGatewayRequestId: undefined,
      },
      {
        name: "Cloudflare infra error (error code 1042)",
        fetchImpl: async () =>
          new Response(`error code: 1042 ${secretInBody}`, {
            status: 522,
            headers: {
              "Content-Type": "text/plain",
              "CF-Ray": "8deadbeef-SJC",
            },
          }),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "cloudflare_infra_error",
        expectedUpstreamStatus: 522,
        expectedGatewayRequestId: undefined,
      },
      {
        name: "Gateway HTTP 503 error envelope",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              requestId: "gw-err-503",
              error: {
                code: "PROVIDER_UNAVAILABLE",
                message: `Unavailable ${secretInBody}`,
                retryable: true,
                source: "gateway",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            {
              status: 503,
              headers: {
                "Content-Type": "application/json",
                "X-Request-Id": "gw-err-503",
              },
            },
          ),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "gateway_http_error",
        expectedUpstreamStatus: 503,
        expectedGatewayRequestId: "gw-err-503",
      },
      {
        name: "non-JSON 200 response",
        fetchImpl: async () =>
          new Response(`<html>${secretInBody}</html>`, {
            status: 200,
            headers: {
              "Content-Type": "text/html",
              "X-Request-Id": "gw-nonjson-200",
            },
          }),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "invalid_gateway_response",
        expectedUpstreamStatus: 200,
        expectedGatewayRequestId: "gw-nonjson-200",
      },
      {
        name: "invalid Gateway response schema",
        fetchImpl: async () =>
          new Response(JSON.stringify({ invalid: secretInBody }), {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "gw-schema-200",
            },
          }),
        expectedStatus: 503,
        expectedCode: "GATEWAY_UNAVAILABLE",
        expectedEvent: "mcp.auth.gateway_unavailable",
        expectedFailureKind: "schema_validation_failed",
        expectedUpstreamStatus: 200,
        expectedGatewayRequestId: "gw-schema-200",
      },
      {
        name: "authentication rejection (401)",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              requestId: "gw-auth-401",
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
                "X-Request-Id": "gw-auth-401",
              },
            },
          ),
        expectedStatus: 401,
        expectedCode: "AUTHENTICATION_FAILED",
        expectedEvent: "mcp.auth.rejected",
        expectedFailureKind: "auth_rejected",
        expectedUpstreamStatus: 401,
        expectedGatewayRequestId: "gw-auth-401",
      },
      {
        name: "rate-limit rejection (429)",
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              requestId: "gw-rl-429",
              error: {
                code: "RATE_LIMIT_EXCEEDED",
                message: "Rate limited.",
                retryable: true,
                retryAfterMs: 30_000,
                source: "gateway",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "30",
                "X-Request-Id": "gw-rl-429",
              },
            },
          ),
        expectedStatus: 429,
        expectedCode: "RATE_LIMIT_EXCEEDED",
        expectedEvent: "mcp.auth.gateway_rate_limited",
        expectedFailureKind: "rate_limited",
        expectedUpstreamStatus: 429,
        expectedGatewayRequestId: "gw-rl-429",
      },
      {
        name: "gateway timeout",
        fetchImpl: () => new Promise(() => {}),
        requestDeadlineMs: 120,
        expectedStatus: 504,
        expectedCode: "REQUEST_TIMEOUT",
        expectedEvent: ["mcp.auth.timeout", "mcp.auth.gateway_timeout"],
        expectedFailureKind: "timeout",
        expectedUpstreamStatus: undefined,
        expectedGatewayRequestId: undefined,
      },
      {
        name: "caller cancellation",
        fetchImpl: () => new Promise(() => {}),
        cancelAfterMs: 25,
        expectedStatus: 408,
        expectedCode: "REQUEST_CANCELLED",
        expectedEvent: "mcp.auth.cancelled",
        expectedFailureKind: "cancelled",
        expectedUpstreamStatus: undefined,
        expectedGatewayRequestId: undefined,
      },
    ];

    for (const s of scenarios) {
      const logs: McpWorkerLogEntry[] = [];
      const app = createMcpWorkerApp({
        gatewayFetch: s.fetchImpl,
        requestDeadlineMs: s.requestDeadlineMs,
        logSink: (entry) => logs.push(entry),
      });
      const bindings = makeBindings({
        MCP_GATEWAY_TRANSPORT: "http",
        MCP_GATEWAY_URL: "https://gateway.example.com",
        GATEWAY: undefined,
      });

      const controller = new AbortController();
      if (s.cancelAfterMs !== undefined) {
        setTimeout(
          () => controller.abort(new DOMException("Cancelled", "AbortError")),
          s.cancelAfterMs,
        );
      }

      const res = await app.fetch(
        new Request("https://mcp.poros.test/mcp", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${TOKEN_VALID}`,
            "Content-Type": "application/json",
          },
          body: "{}",
          signal: controller.signal,
        }),
        bindings,
      );

      expect(res.status, s.name).toBe(s.expectedStatus);
      const rawResText = await res.text();
      expect(
        rawResText,
        `${s.name} response must not leak token`,
      ).not.toContain(TOKEN_VALID);
      expect(rawResText, `${s.name} response must not leak body`).not.toContain(
        "super-sensitive-upstream-body-leak",
      );

      const json = JSON.parse(rawResText) as { error: { code: string } };
      expect(json.error.code, s.name).toBe(s.expectedCode);

      // Exactly one structured log line per failed request (no duplicate logging).
      expect(logs, s.name).toHaveLength(1);
      const entry = logs[0]!;
      if (Array.isArray(s.expectedEvent)) {
        expect(s.expectedEvent, s.name).toContain(entry.event);
      } else {
        expect(entry.event, s.name).toBe(s.expectedEvent);
      }
      expect(entry.transport, s.name).toBe("http");
      expect(entry.failureKind, s.name).toBe(s.expectedFailureKind);
      expect(entry.upstreamStatus, s.name).toBe(s.expectedUpstreamStatus);
      expect(entry.gatewayRequestId, s.name).toBe(s.expectedGatewayRequestId);

      const serializedLog = JSON.stringify(entry);
      expect(serializedLog, `${s.name} log must not leak token`).not.toContain(
        TOKEN_VALID,
      );
      expect(serializedLog, `${s.name} log must not leak body`).not.toContain(
        "super-sensitive-upstream-body-leak",
      );
      expect(
        serializedLog,
        `${s.name} log must not leak gateway URL`,
      ).not.toContain("gateway.example.com");
    }
  });
});
