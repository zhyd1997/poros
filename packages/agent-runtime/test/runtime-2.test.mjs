import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "../dist/index.js";

test("gateway mode validates capabilities, enforces principal authz, preserves redaction, and propagates cancellation", async () => {
  const secretToken = "pgw_top_secret_principal_token_9999";
  let capabilitiesCalls = 0;
  let executeCalls = 0;

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: secretToken,
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/capabilities") {
          capabilitiesCalls++;
          assert.equal(
            new Headers(init?.headers).get("authorization"),
            `Bearer ${secretToken}`,
          );
          return new Response(
            JSON.stringify({
              apiVersion: "v1",
              principalId: "agent-alpha",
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
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (parsed.pathname === "/v1/providers/mock/execute") {
          executeCalls++;
          // Simulate leaked token in error message to verify redaction
          return new Response(
            JSON.stringify({
              requestId: "req-1",
              error: {
                code: "QUOTA_EXCEEDED",
                message: `Quota exceeded for ${secretToken}`,
                retryable: false,
                retryAfterMs: 3600_000,
                source: "gateway",
                provider: "mock",
                usage: { upstreamDispatched: false, requests: 0 },
              },
            }),
            { status: 429, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  // listProviders calls /v1/capabilities only (zero /execute calls)
  const listed = await runtime.listProviders();
  assert.equal(listed.principalId, "agent-alpha");
  assert.equal(
    listed.providers.find((p) => p.id === "mock")?.status,
    "available",
  );
  assert.equal(
    listed.providers.find((p) => p.id === "exa")?.status,
    "unauthorized",
  );
  assert.equal(capabilitiesCalls, 1);
  assert.equal(executeCalls, 0);

  // validateRequest distinguishes local vs gateway authorization without /execute calls
  const validated = await runtime.validateRequest({
    query: "Frontend",
    providers: ["exa"],
  });
  assert.equal(validated.valid, false);
  assert.equal(validated.validationScope.local, true);
  assert.equal(validated.validationScope.gateway, true);
  assert.ok(
    validated.issues.some(
      (i) => i.scope === "gateway" && i.code === "provider-unauthorized",
    ),
  );
  assert.equal(executeCalls, 0);

  // search handles quota exhaustion cleanly without leaking secretToken
  const quotaResult = await runtime.search({
    query: "Frontend",
    providers: ["mock"],
  });
  assert.equal(quotaResult.metadata.status, "failed");
  assert.equal(quotaResult.errors[0]?.code, "rate-limited");
  assert.ok(!JSON.stringify(quotaResult).includes(secretToken));
  assert.equal(executeCalls, 1);

  // Pre-aborted signal propagates cancellation without dispatching
  const controller = new AbortController();
  controller.abort(new DOMException("Cancelled", "AbortError"));
  const cancelledResult = await runtime.search(
    { query: "Frontend", providers: ["mock"] },
    { signal: controller.signal },
  );
  assert.equal(cancelledResult.metadata.providers[0]?.stopReason, "cancelled");
  assert.equal(executeCalls, 1);
});
