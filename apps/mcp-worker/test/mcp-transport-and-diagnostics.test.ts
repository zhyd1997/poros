import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import { loadMcpWorkerConfig } from "../src/config.js";
import { SERVICE_BINDING_INTERNAL_ORIGIN } from "../src/transport.js";
import type { GatewayServiceBinding, McpWorkerLogEntry } from "../src/types.js";
import {
  TOKEN_VALID,
  TOKEN_EXPIRED,
  TOKEN_REVOKED,
  createServiceBindingGateway,
  makeBindings,
} from "./mcp-transport-and-diagnostics-helpers.js";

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
});
