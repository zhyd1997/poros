import { env } from "cloudflare:test";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  consumeBoundedMcpResponse,
  readBoundedRequestBody,
} from "../src/stream.js";
import type { McpWorkerBindings, McpWorkerLogEntry } from "../src/types.js";

const TOKEN_A = "pgw_lifecycle_principal_a_token_123456";
const TOKEN_B = "pgw_lifecycle_principal_b_token_987654";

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

function makeCapabilities(principalId: string): CapabilitiesResponse {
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

function createGatewayMock(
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

describe("apps/mcp-worker P0/P1 transport lifecycle, deadlines, and bounded streams", () => {
  it("keeps MCP handler alive until delayed SSE response body completes, closes exactly once, and handles JSON + notifications + headers cleanly", async () => {
    const gateway = createGatewayMock({ executeDelayMs: 60 });
    const lifecycleEvents: string[] = [];
    let closeCalls = 0;

    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: () => {},
      responseMode: "sse",
      createMcpHandlerFn: ((factory, opts) => {
        const inner = createMcpHandler(factory, opts);
        return {
          ...inner,
          fetch: async (req, reqOpts) => {
            lifecycleEvents.push("fetch-start");
            const res = await inner.fetch(req, reqOpts);
            lifecycleEvents.push("fetch-returned");
            return res;
          },
          close: async () => {
            closeCalls++;
            lifecycleEvents.push(`close-${closeCalls}`);
            return inner.close();
          },
        };
      }) as typeof createMcpHandler,
    });
    const bindings = workerBindings();

    // 1. Modern 2026-07-28 delayed SSE tool call (reproduces & verifies fix for v0.3.0 premature close bug)
    const sseReq = new Request("https://mcp.poros.test/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${TOKEN_A}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/call",
        "Mcp-Name": "poros_search",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "poros_search",
          arguments: { query: "Frontend", providers: ["mock"] },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

    const sseRes = await app.fetch(sseReq, bindings);
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("content-length")).toBeNull();
    expect(sseRes.headers.get("x-request-id")).toBeTruthy();
    const sseText = await sseRes.text();
    expect(sseText).toContain("event: message");
    expect(sseText).toContain("principal-a");
    expect(closeCalls).toBe(1);
    expect(lifecycleEvents).toEqual([
      "fetch-start",
      "fetch-returned",
      "close-1",
    ]);

    // 2. Notification returns 202 with empty/null body and closes exactly once
    closeCalls = 0;
    const notifRes = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        }),
      }),
      bindings,
    );
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");
    expect(closeCalls).toBe(1);

    // 3. Official 2025-era legacy client over SSE + 2026-era auto JSON client both succeed
    for (const mode of ["legacy", "auto"] as const) {
      const transport = new StreamableHTTPClientTransport(
        new URL("https://mcp.poros.test/mcp"),
        {
          fetch: async (input, init) => {
            const r =
              input instanceof Request
                ? input
                : new Request(String(input), init);
            const h = new Headers(r.headers);
            h.set("Authorization", `Bearer ${TOKEN_A}`);
            return app.fetch(new Request(r, { headers: h }), bindings);
          },
        },
      );
      const client = new Client(
        { name: "lifecycle-client", version: "0.3.0" },
        mode === "auto" ? { versionNegotiation: { mode: "auto" } } : undefined,
      );
      try {
        await client.connect(transport);
        const res = await client.callTool({
          name: "poros_search",
          arguments: { query: "Frontend", providers: ["mock"] },
        });
        expect(res.isError).not.toBe(true);
        const sc = res.structuredContent as {
          opportunities: { job: { title: string } }[];
        };
        expect(sc.opportunities[0]?.job.title).toContain("principal-a");
      } finally {
        await client.close();
      }
    }
  });

  it("removes stale Content-Length and handles 204/empty responses and cross-chunk secret detection deterministically", async () => {
    const secret = TOKEN_A;
    // Split secret right down the middle across two UTF-8 chunks + multibyte Chinese boundary
    const half = Math.floor(secret.length / 2);
    const enc = new TextEncoder();
    const part1 = enc.encode(
      `event: message\ndata: {"中文":"测试","leak":"${secret.slice(0, half)}`,
    );
    const part2 = enc.encode(`${secret.slice(half)}"}\n\n`);

    let readerCancelled = false;
    let pulledChunks = 0;
    const queued = [
      part1,
      part2,
      enc.encode("trailing data that must not be read"),
    ];
    const chunkedSecretStream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const next = queued[pulledChunks++];
          if (next) {
            controller.enqueue(next);
          } else {
            controller.close();
          }
        },
        cancel() {
          readerCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );

    const consumed = await consumeBoundedMcpResponse(
      new Response(chunkedSecretStream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
        },
      }),
      { maxBytes: 4096, secrets: [secret] },
    );
    expect(consumed).toEqual({ ok: false, reason: "secret-detected" });
    expect(readerCancelled).toBe(true);
    expect(pulledChunks).toBeLessThanOrEqual(2);

    // Oversized response lying about Content-Length still cancelled and rejected when stream exceeds ceiling
    let oversizeCancelled = false;
    const lyingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        oversizeCancelled = true;
      },
    });
    const oversized = await consumeBoundedMcpResponse(
      new Response(lyingStream, {
        status: 200,
        headers: { "Content-Length": "100" },
      }),
      { maxBytes: 2048, secrets: [] },
    );
    expect(oversized).toEqual({ ok: false, reason: "too-large" });
    expect(oversizeCancelled).toBe(true);

    // Request body with lying Content-Length or invalid Content-Length rejected deterministically
    const badCl = await readBoundedRequestBody(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: { "Content-Length": "1e5" },
        body: "{}",
      }),
      4096,
    );
    expect(badCl).toEqual({
      ok: false,
      reason: "invalid-content-length",
      status: 400,
    });

    // Stale Content-Length stripped and 204 empty response handled cleanly in app.ts
    let closeCount = 0;
    const gateway = createGatewayMock();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: () => {},
      createMcpHandlerFn: (() => ({
        fetch: async () =>
          new Response(null, {
            status: 204,
            headers: { "Content-Length": "1234", "X-Custom-MCP": "kept" },
          }),
        close: async () => {
          closeCount++;
        },
      })) as unknown as typeof createMcpHandler,
    });

    const res204 = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      workerBindings(),
    );
    expect(res204.status).toBe(204);
    expect(res204.headers.get("content-length")).toBeNull();
    expect(res204.headers.get("x-custom-mcp")).toBe("kept");
    expect(closeCount).toBe(1);
  });

  it("enforces full-lifecycle deadlines without stage reset, aborts stalled request/response bodies, and distinguishes caller cancellation (408) from host timeout (504)", async () => {
    const logs: McpWorkerLogEntry[] = [];

    // 1. Stalled request body hits host deadline -> 504 REQUEST_TIMEOUT & reader cancelled
    let reqStreamCancelled = false;
    const stalledReqBody = new ReadableStream<Uint8Array>({
      start() {
        // Never enqueue or close
      },
      cancel() {
        reqStreamCancelled = true;
      },
    });
    const fastGateway = createGatewayMock();
    const timeoutApp = createMcpWorkerApp({
      gatewayFetch: fastGateway.fetchImpl,
      requestDeadlineMs: 80,
      logSink: (e) => logs.push(e),
    });

    const stalledReqRes = await timeoutApp.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: stalledReqBody,
        // @ts-expect-error duplex is required for streaming Request bodies in undici/workerd
        duplex: "half",
      }),
      workerBindings(),
    );
    expect(stalledReqRes.status).toBe(504);
    expect(
      ((await stalledReqRes.json()) as { error: { code: string } }).error.code,
    ).toBe("REQUEST_TIMEOUT");
    expect(reqStreamCancelled).toBe(true);

    // 2. Stalled response body hits host deadline -> 504 REQUEST_TIMEOUT & handler closed exactly once
    let stalledResCancelled = false;
    let stalledHandlerCloses = 0;
    const stalledResApp = createMcpWorkerApp({
      gatewayFetch: fastGateway.fetchImpl,
      requestDeadlineMs: 80,
      logSink: () => {},
      createMcpHandlerFn: (() => ({
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start() {},
              cancel() {
                stalledResCancelled = true;
              },
            }),
            { status: 200, headers: { "Content-Type": "text/event-stream" } },
          ),
        close: async () => {
          stalledHandlerCloses++;
        },
      })) as unknown as typeof createMcpHandler,
    });
    const stalledRespOut = await stalledResApp.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      workerBindings(),
    );
    expect(stalledRespOut.status).toBe(504);
    expect(stalledResCancelled).toBe(true);
    expect(stalledHandlerCloses).toBe(1);

    // 3. Single overall deadline does NOT reset across auth + search stages
    // Auth takes 60ms, search takes 60ms -> combined 120ms exceeds 90ms overall deadline
    const multiStageGateway = createGatewayMock({
      capabilitiesDelayMs: 60,
      executeDelayMs: 120,
    });
    const multiStageApp = createMcpWorkerApp({
      gatewayFetch: multiStageGateway.fetchImpl,
      requestDeadlineMs: 90,
      logSink: () => {},
    });
    const multiStageRes = await multiStageApp.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "poros_search",
            arguments: { query: "Frontend", providers: ["mock"] },
          },
        }),
      }),
      workerBindings(),
    );
    // Either outer Worker 504 timeout or Core SearchResult reporting stopReason="deadline"
    if (multiStageRes.status === 504) {
      expect(
        ((await multiStageRes.json()) as { error: { code: string } }).error
          .code,
      ).toBe("REQUEST_TIMEOUT");
    } else {
      const bodyText = await multiStageRes.text();
      expect(bodyText).toContain("deadline");
    }

    // 4. Caller disconnect during authentication -> 408 REQUEST_CANCELLED (not 503 or 504)
    const slowAuthGateway = createGatewayMock({ capabilitiesDelayMs: 500 });
    const cancelAuthApp = createMcpWorkerApp({
      gatewayFetch: slowAuthGateway.fetchImpl,
      requestDeadlineMs: 5000,
      logSink: () => {},
    });
    const ac = new AbortController();
    setTimeout(
      () => ac.abort(new DOMException("Client disconnected", "AbortError")),
      25,
    );
    const cancelAuthRes = await cancelAuthApp.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TOKEN_A}`,
          "Content-Type": "application/json",
        },
        body: "{}",
        signal: ac.signal,
      }),
      workerBindings(),
    );
    expect(cancelAuthRes.status).toBe(408);
    expect(
      ((await cancelAuthRes.json()) as { error: { code: string } }).error.code,
    ).toBe("REQUEST_CANCELLED");
  });

  it("isolates concurrent request cancellations and preserves usage metadata when response-size fitting runs in MCP Worker", async () => {
    const abortedPrincipals: string[] = [];
    const gateway = createGatewayMock({
      executeDelayMs: 80,
      opportunitiesCount: 10,
      onExecuteAborted: (p) => abortedPrincipals.push(p),
    });

    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: () => {},
    });
    const bindings = workerBindings({
      MCP_MAX_RESPONSE_BODY_BYTES: "8192",
    });

    const controllerA = new AbortController();
    const makeSearchReq = (token: string, signal?: AbortSignal) =>
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": "poros_search",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "poros_search",
            arguments: { query: "前端工程师", providers: ["mock"] },
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
        ...(signal ? { signal } : {}),
      });

    // Cancel principal A mid-flight while principal B completes concurrently
    const reqAPromise = app.fetch(
      makeSearchReq(TOKEN_A, controllerA.signal),
      bindings,
    );
    const reqBPromise = app.fetch(makeSearchReq(TOKEN_B), bindings);
    setTimeout(
      () => controllerA.abort(new DOMException("Cancelled A", "AbortError")),
      25,
    );

    const [resA, resB] = await Promise.all([reqAPromise, reqBPromise]);

    // Principal A was cancelled without affecting Principal B
    expect(
      resA.status === 408 || (await resA.text()).includes("cancelled"),
    ).toBe(true);
    expect(abortedPrincipals).not.toContain("principal-b");

    // Principal B succeeded with deterministic response fitting within 8192 bytes & preserved usage!
    expect(resB.status).toBe(200);
    const bodyB = await resB.text();
    expect(new TextEncoder().encode(bodyB).byteLength).toBeLessThanOrEqual(
      8192,
    );
    const jsonB = JSON.parse(bodyB) as {
      result: {
        structuredContent: {
          opportunities: unknown[];
          metadata: {
            status: string;
            usage: { requests: number };
            responseLimit?: {
              limited: boolean;
              originalCount: number;
              returnedCount: number;
              omittedCount: number;
            };
          };
        };
      };
    };
    const sc = jsonB.result.structuredContent;
    expect(sc.metadata.status).toBe("complete");
    expect(sc.metadata.usage.requests).toBe(1);
    expect(sc.metadata.responseLimit?.limited).toBe(true);
    expect(sc.metadata.responseLimit?.originalCount).toBe(10);
    expect(sc.metadata.responseLimit?.returnedCount).toBe(
      sc.opportunities.length,
    );
    expect(sc.metadata.responseLimit?.omittedCount).toBe(
      10 - sc.opportunities.length,
    );
    expect(sc.opportunities.length).toBeGreaterThan(0);
    expect(sc.opportunities.length).toBeLessThan(10);
  });
});
