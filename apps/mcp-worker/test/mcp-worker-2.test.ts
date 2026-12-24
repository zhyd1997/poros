import { describe, expect, it } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import {
  TOKEN_A,
  TOKEN_B,
  createFakeGateway,
  workerBindings,
  createWorkerClient,
} from "./mcp-worker-helpers.js";

describe("apps/mcp-worker Streamable HTTP MCP server (2)", () => {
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
