import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import {
  ACTIVE_TOKEN,
  FIXED_NOW,
  buildTestPrincipals,
} from "./gateway-helpers.js";

const SENTINEL_QUERY = "SENTINEL_GATEWAY_QUERY_9f3a";
const SENTINEL_TOKEN = ACTIVE_TOKEN;

describe("Gateway structured logging integration", () => {
  it("keeps the historical injected sink contract on success and records correlation", async () => {
    const logs: Array<{ level: string; payload: Record<string, unknown> }> = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async () =>
        new Response(JSON.stringify({ results: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      logSink: (level, line) =>
        logs.push({
          level,
          payload: JSON.parse(line) as Record<string, unknown>,
        }),
    });

    const res = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "X-Correlation-Id": "mcp_req_corr_0001",
        },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(logs.length).toBeGreaterThanOrEqual(1);
    const capabilities = logs.find(
      (entry) => entry.payload.event === "gateway.capabilities",
    );
    expect(capabilities?.level).toBe("info");
    expect(capabilities?.payload.requestId).toBeTruthy();
    expect(capabilities?.payload.correlationId).toBe("mcp_req_corr_0001");
    expect(JSON.stringify(logs)).not.toContain(SENTINEL_TOKEN);
  });

  it("records retryCount on failure when usage.retries is known", async () => {
    const logs: Record<string, unknown>[] = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      fetch: async () =>
        new Response("upstream failed SENTINEL_GATEWAY_ERROR", { status: 503 }),
      logSink: (_level, line) =>
        logs.push(JSON.parse(line) as Record<string, unknown>),
    });

    const res = await app.fetch(
      new Request("https://gateway.test/v1/providers/greenhouse/execute", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + ACTIVE_TOKEN,
          "Content-Type": "application/json",
          "X-Request-Id": "mcp_req_corr_0002",
        },
        body: JSON.stringify({
          operation: "search",
          input: {
            query: { text: SENTINEL_QUERY },
            limit: 5,
            options: { boards: ["acme"] },
          },
        }),
      }),
      env,
    );
    expect(res.status).toBeGreaterThanOrEqual(500);
    const failure = logs.find(
      (entry) =>
        entry.event === "gateway.execute.upstream_error" ||
        entry.event === "gateway.error",
    );
    expect(failure).toBeTruthy();
    expect(failure?.correlationId).toBe("mcp_req_corr_0002");
    expect(typeof failure?.retryCount).toBe("number");
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(SENTINEL_QUERY);
    expect(serialized).not.toContain("SENTINEL_GATEWAY_ERROR");
    expect(serialized).not.toContain(SENTINEL_TOKEN);
  });

  it("does not change a successful response when the sink throws", async () => {
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildTestPrincipals(),
      logSink: () => {
        throw new Error("sink exploded SENTINEL_SINK");
      },
    });
    const res = await app.fetch(
      new Request("https://gateway.test/v1/capabilities", {
        headers: { Authorization: "Bearer " + ACTIVE_TOKEN },
      }),
      env,
    );
    expect(res.status).toBe(200);
  });
});
