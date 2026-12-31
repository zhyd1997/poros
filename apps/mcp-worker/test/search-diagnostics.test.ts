import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { createMcpWorkerApp } from "../src/app.js";
import type { McpWorkerBindings } from "../src/types.js";
import {
  TOKEN_A,
  TOKEN_B,
  createFakeGateway,
  createWorkerClient,
  workerBindings,
} from "./mcp-worker-helpers.js";

type CapturedHttp = { status: number; requestId: string | null };

function createCapturingClient(params: {
  app: ReturnType<typeof createMcpWorkerApp>;
  bindings: McpWorkerBindings;
  token: string;
}) {
  const captured: CapturedHttp[] = [];
  const transport = new StreamableHTTPClientTransport(
    new URL("https://mcp.poros.test/mcp"),
    {
      fetch: async (input, init) => {
        const req =
          input instanceof Request ? input : new Request(String(input), init);
        const headers = new Headers(req.headers);
        headers.set("Authorization", `Bearer ${params.token}`);
        const cloned = req.clone();
        const response = await params.app.fetch(
          new Request(req, { headers }),
          params.bindings,
        );
        const payload = await cloned.text();
        if (payload.includes('"poros_search"')) {
          captured.push({
            status: response.status,
            requestId: response.headers.get("X-Request-Id"),
          });
        }
        return response;
      },
    },
  );
  const client = new Client({ name: "vitest-mcp-client", version: "0.3.0" });
  return { client, transport, captured };
}

function lastSearchHttp(captured: CapturedHttp[]): CapturedHttp {
  const match = captured.at(-1);
  if (!match) throw new Error("missing captured HTTP response");
  return match;
}

const SENTINEL_QUERY = "SENTINEL_WORKER_QUERY_22cd";
const SENTINEL_URL = "https://jobs.example.com/sentinel-path";

function searchEvents(logs: Record<string, unknown>[]) {
  return logs.filter(
    (entry) =>
      entry.event === "search.completed" ||
      entry.event === "search.failed" ||
      entry.event === "search.provider.completed",
  );
}

describe("MCP Worker search diagnostics", () => {
  it("records one complete search terminal event under HTTP 200", async () => {
    const logs: Record<string, unknown>[] = [];
    const httpLogs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: (entry) => httpLogs.push({ ...entry }),
      searchLogSink: (entry) => logs.push({ ...entry }),
    });
    const bindings = workerBindings({ POROS_LOG_LEVEL: "info" });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings,
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: SENTINEL_QUERY, providers: ["mock"] },
      });
      expect(res.isError).not.toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      expect(http.requestId).toBeTruthy();
      const structured = res.structuredContent as {
        metadata: { executionId: string; counts: { returned: number } };
      };
      expect(
        logs.find((entry) => entry.event === "search.completed")?.executionId,
      ).toBe(structured.metadata.executionId);
      expect(
        logs.find((entry) => entry.event === "search.completed")?.requestId,
      ).toBe(http.requestId);
      expect(
        httpLogs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
      const terminals = logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.searchStatus).toBe("complete");
      expect(terminals[0]?.selectionMode).toBe("explicit");
      expect(terminals[0]?.profile).toBeUndefined();
      expect(terminals[0]?.returned).toBe(1);
      expect(terminals[0]?.requestId).toBeTruthy();
      expect(
        Number(terminals[0]?.completedProviders) +
          Number(terminals[0]?.partialProviders) +
          Number(terminals[0]?.failedProviders) +
          Number(terminals[0]?.skippedProviders),
      ).toBe(terminals[0]?.providerCount);
      expect(
        logs.filter((entry) => entry.event === "search.provider.completed"),
      ).toHaveLength(0);
      expect(JSON.stringify(logs)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(logs)).not.toContain(TOKEN_A);
    } finally {
      await client.close();
    }
  });

  it("shows business failure on HTTP 200 and locates abnormal providers at info", async () => {
    const logs: Record<string, unknown>[] = [];
    const httpLogs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: (entry) => httpLogs.push({ ...entry }),
      searchLogSink: (entry) => logs.push({ ...entry }),
    });
    const bindings = workerBindings({ POROS_LOG_LEVEL: "info" });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings,
      token: TOKEN_B,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["exa"] },
      });
      expect(res.isError).not.toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      expect(http.requestId).toBeTruthy();
      const structured = res.structuredContent as {
        metadata: { status: string; executionId: string };
      };
      expect(structured.metadata.status).toBe("failed");
      const terminals = logs.filter(
        (entry) =>
          entry.event === "search.completed" || entry.event === "search.failed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.event).toBe("search.failed");
      expect(terminals[0]?.searchStatus).toBe("failed");
      expect(terminals[0]?.level).toBe("error");
      expect(terminals[0]?.executionId).toBe(structured.metadata.executionId);
      expect(terminals[0]?.requestId).toBe(http.requestId);
      expect(
        httpLogs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
      const providerLogs = logs.filter(
        (entry) => entry.event === "search.provider.completed",
      );
      expect(providerLogs).toHaveLength(1);
      expect(providerLogs[0]?.provider).toBe("exa");
      expect(providerLogs[0]?.level).toBe("warn");
      expect(providerLogs[0]?.executionId).toBe(
        structured.metadata.executionId,
      );
    } finally {
      await client.close();
    }
  });

  it("does not emit search events for auth rejection or non-search tools", async () => {
    const logs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      searchLogSink: (entry) => logs.push({ ...entry }),
    });
    const bindings = workerBindings();
    const unauthorized = await app.fetch(
      new Request("https://mcp.poros.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "poros_search",
            arguments: { query: SENTINEL_QUERY, providers: ["mock"] },
          },
        }),
      }),
      bindings,
    );
    expect(unauthorized.status).toBe(401);
    expect(searchEvents(logs)).toHaveLength(0);

    const { client, transport } = createWorkerClient({
      app,
      bindings,
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const listed = await client.callTool({
        name: "poros_list_providers",
        arguments: {},
      });
      expect(listed.isError).not.toBe(true);
      expect(searchEvents(logs)).toHaveLength(0);
    } finally {
      await client.close();
    }
  });

  it("records result and response limits separately and keeps a single terminal event", async () => {
    const logs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway({
      onExecute: () =>
        new Response(
          JSON.stringify({
            requestId: "gw-many-1",
            provider: "mock",
            operation: "search",
            data: {
              opportunities: Array.from({ length: 6 }, (_, index) => ({
                title: `Role ${index} ${SENTINEL_QUERY}`,
                language: "en",
                company: "Synthetic Labs",
                excerpt: "Remote TypeScript role.",
                locations: ["Remote"],
                remoteEligible: true,
                geoRestrictions: null,
                employmentTypes: ["full-time"],
                salary: null,
                requiredSkills: ["TypeScript"],
                publishedAt: "2026-12-05T12:00:00Z",
                updatedAt: null,
                applicationUrl: `${SENTINEL_URL}/${index}`,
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
                    provider: "mock",
                    url: `${SENTINEL_URL}/${index}`,
                    postingId: `mock-${index}`,
                    retrievedAt: "2026-12-06T00:00:00Z",
                    evidence: [
                      {
                        field: "remoteEligible",
                        excerpt: "Remote",
                        status: "confirmed",
                      },
                    ],
                  },
                ],
              })),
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
            metadata: { durationMs: 8, quotaUnits: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      searchLogSink: (entry) => logs.push({ ...entry }),
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "debug" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const limited = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 2 },
        },
      });
      expect(limited.isError, JSON.stringify(limited)).not.toBe(true);
      const terminals = logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.resultLimited).toBe(true);
      expect(terminals[0]?.responseLimited).toBe(false);
      const structured = limited.structuredContent as {
        metadata: { counts: { returned: number } };
        opportunities: unknown[];
      };
      expect(terminals[0]?.returned).toBe(structured.metadata.counts.returned);
      expect(structured.opportunities.length).toBe(
        structured.metadata.counts.returned,
      );
      expect(JSON.stringify(logs)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(logs)).not.toContain(SENTINEL_URL);

      logs.length = 0;
      const byteLimited = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          response: { maxResponseBytes: 4096, projection: "compact" },
        },
      });
      expect(byteLimited.isError, JSON.stringify(byteLimited)).not.toBe(true);
      const byteTerminals = logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(byteTerminals).toHaveLength(1);
      expect(byteTerminals[0]?.responseLimited).toBe(true);

      logs.length = 0;
      const bothLimited = await client.callTool({
        name: "poros_search",
        arguments: {
          query: "Frontend",
          providers: ["mock"],
          execution: { maxResults: 4 },
          response: { maxResponseBytes: 2800, projection: "compact" },
        },
      });
      expect(bothLimited.isError, JSON.stringify(bothLimited)).not.toBe(true);
      const bothTerminals = logs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(bothTerminals).toHaveLength(1);
      expect(bothTerminals[0]?.resultLimited).toBe(true);
      expect(bothTerminals[0]?.responseLimited).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("keeps tool results when the search sink throws", async () => {
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      searchLogSink: () => {
        throw new Error("search sink failed");
      },
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings(),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      expect(res.isError).not.toBe(true);
    } finally {
      await client.close();
    }
  });

  it("records a named profile and keeps HTTP logs on the same request id", async () => {
    const searchLogs: Record<string, unknown>[] = [];
    const httpLogs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: async (input, init) => {
        const response = await gateway.fetchImpl(input, init);
        const url = new URL(
          input instanceof Request ? input.url : String(input),
        );
        if (url.pathname !== "/v1/capabilities") return response;
        const payload = (await response.json()) as Record<string, unknown>;
        return Response.json({
          ...payload,
          allowedProfiles: ["quick", "standard", "deep"],
        });
      },
      logSink: (entry) => httpLogs.push({ ...entry }),
      searchLogSink: (entry) => searchLogs.push({ ...entry }),
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", profile: "quick" },
      });
      expect(res.isError, JSON.stringify(res)).not.toBe(true);
      const terminals = searchLogs.filter(
        (entry) => entry.event === "search.completed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.profile).toBe("quick");
      expect(terminals[0]?.selectionMode).toBeUndefined();
      expect(
        httpLogs.some((entry) => entry.requestId === terminals[0]?.requestId),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("records a provider timeout partial search as warn", async () => {
    const logs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway({
      onExecute: () =>
        new Response(
          JSON.stringify({
            requestId: "gw-timeout-1",
            provider: "mock",
            operation: "search",
            data: {
              opportunities: [
                {
                  title: "Timeout Partial Role",
                  language: "en",
                  company: "Synthetic Labs",
                  excerpt: "Remote TypeScript role.",
                  locations: ["Remote"],
                  remoteEligible: true,
                  geoRestrictions: null,
                  employmentTypes: ["full-time"],
                  salary: null,
                  requiredSkills: ["TypeScript"],
                  publishedAt: "2026-12-05T12:00:00Z",
                  updatedAt: null,
                  applicationUrl: "https://jobs.example.com/timeout-partial",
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
                      provider: "mock",
                      url: "https://jobs.example.com/timeout-partial",
                      postingId: "mock-timeout",
                      retrievedAt: "2026-12-06T00:00:00Z",
                      evidence: [
                        {
                          field: "remoteEligible",
                          excerpt: "Remote",
                          status: "confirmed",
                        },
                      ],
                    },
                  ],
                },
              ],
              nextCursor: "page-2",
              errors: [
                {
                  provider: "mock",
                  code: "timeout",
                  message: "SENTINEL_TIMEOUT_MESSAGE",
                  retryable: true,
                },
              ],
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
            metadata: { durationMs: 12, quotaUnits: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    const httpLogs: Record<string, unknown>[] = [];
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: (entry) => httpLogs.push({ ...entry }),
      searchLogSink: (entry) => logs.push({ ...entry }),
    });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["mock"] },
      });
      expect(res.isError, JSON.stringify(res)).not.toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      expect(http.requestId).toBeTruthy();
      const structured = res.structuredContent as {
        metadata: { status: string; executionId?: string };
      };
      expect(structured.metadata.status).toBe("partial");
      const terminals = logs.filter(
        (entry) =>
          entry.event === "search.completed" || entry.event === "search.failed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.event).toBe("search.completed");
      expect(terminals[0]?.level).toBe("warn");
      expect(terminals[0]?.requestId).toBe(http.requestId);
      if (structured.metadata.executionId) {
        expect(terminals[0]?.executionId).toBe(structured.metadata.executionId);
      }
      expect(
        httpLogs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
      expect(
        logs.some(
          (entry) =>
            entry.event === "search.provider.completed" &&
            entry.level === "warn",
        ),
      ).toBe(true);
      expect(JSON.stringify(logs)).not.toContain("SENTINEL_TIMEOUT_MESSAGE");
    } finally {
      await client.close();
    }
  });

  it("records an MCP tool error on HTTP 200 with one failed diagnostic", async () => {
    const logs: Record<string, unknown>[] = [];
    const httpLogs: Record<string, unknown>[] = [];
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
      logSink: (entry) => httpLogs.push({ ...entry }),
      searchLogSink: (entry) => logs.push({ ...entry }),
    });
    const { client, transport, captured } = createCapturingClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: "poros_search",
        arguments: { query: "Frontend", providers: ["no-such-provider"] },
      });
      expect(res.isError).toBe(true);
      const http = lastSearchHttp(captured);
      expect(http.status).toBe(200);
      const terminals = logs.filter(
        (entry) =>
          entry.event === "search.completed" || entry.event === "search.failed",
      );
      expect(terminals).toHaveLength(1);
      expect(terminals[0]?.event).toBe("search.failed");
      expect(terminals[0]?.requestId).toBe(http.requestId);
      expect(typeof terminals[0]?.errorCode).toBe("string");
      expect(terminals[0]?.executionId).toBeUndefined();
      expect(
        httpLogs.some(
          (entry) =>
            entry.event === "mcp.request.completed" &&
            entry.requestId === http.requestId,
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("writes structured search objects to the default console sink", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const gateway = createFakeGateway();
    const app = createMcpWorkerApp({
      gatewayFetch: gateway.fetchImpl,
    });
    const { client, transport } = createWorkerClient({
      app,
      bindings: workerBindings({ POROS_LOG_LEVEL: "info" }),
      token: TOKEN_A,
    });
    try {
      await client.connect(transport);
      await client.callTool({
        name: "poros_search",
        arguments: { query: SENTINEL_QUERY, providers: ["mock"] },
      });
      const records = info.mock.calls
        .map((call) => call[0])
        .filter(
          (record) =>
            record &&
            typeof record === "object" &&
            (record as { event?: string }).event === "search.completed",
        );
      expect(records).toHaveLength(1);
      expect(JSON.stringify(info.mock.calls)).not.toContain(SENTINEL_QUERY);
      expect(JSON.stringify(debug.mock.calls)).not.toContain(SENTINEL_QUERY);
    } finally {
      info.mockRestore();
      debug.mockRestore();
      await client.close();
    }
  });
});
