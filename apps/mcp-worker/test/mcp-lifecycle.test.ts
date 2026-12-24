import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  consumeBoundedMcpResponse,
  readBoundedRequestBody,
} from "../src/stream.js";
import {
  TOKEN_A,
  workerBindings,
  createGatewayMock,
} from "./mcp-lifecycle-helpers.js";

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
});
