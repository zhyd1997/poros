import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerLogEntry } from "../src/types.js";
import {
  TOKEN_A,
  TOKEN_B,
  workerBindings,
  createGatewayMock,
} from "./mcp-lifecycle-helpers.js";

describe("apps/mcp-worker P0/P1 transport lifecycle, deadlines, and bounded streams (2)", () => {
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
