import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerLogEntry } from "../src/types.js";
import {
  TOKEN_A,
  EXPIRED_TOKEN,
  REVOKED_TOKEN,
  createFakeGateway,
  createMemoryLimiter,
  workerBindings,
  createWorkerClient,
} from "./mcp-worker-helpers.js";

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
      version: "0.5.4",
      appVersion: "0.5.4",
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
});
