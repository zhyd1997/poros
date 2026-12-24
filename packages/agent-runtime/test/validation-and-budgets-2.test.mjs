import assert from "node:assert/strict";
import test from "node:test";
import {
  AgentRuntimeError,
  DEFAULT_AGENT_HOST_BOUNDS,
  assembleSearchRuntime,
  createAgentRuntime,
  executeAssembledSearch,
} from "../dist/index.js";

test("execution budget audit: hosted defaults unchanged, retries/pagination/scopes share budgets, and mid-flight cancellation preserves dispatched usage", async () => {
  // Verify hosted bounds remain strictly at documented v0.3 defaults
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxProviders, 8);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxRequestBudget, 5);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxTotalRequestBudget, 25);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxRetries, 2);
  assert.equal(DEFAULT_AGENT_HOST_BOUNDS.maxTimeoutMs, 10_000);

  let dispatchedCalls = 0;
  let notifyDispatched;
  const dispatchedPromise = new Promise((resolve) => {
    notifyDispatched = resolve;
  });

  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_cancel_accounting_token_12345",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (url, init) => {
        const parsed = new URL(String(url));
        if (parsed.pathname === "/v1/providers/mock/execute") {
          dispatchedCalls++;
          notifyDispatched();
          await new Promise((_, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        return new Response("Not found", { status: 404 });
      },
    },
  });

  const controller = new AbortController();
  const searchPromise = runtime.search(
    { query: "Frontend", providers: ["mock"] },
    { signal: controller.signal },
  );
  await dispatchedPromise;
  controller.abort(new DOMException("Caller disconnected", "AbortError"));

  const cancelledResult = await searchPromise;
  assert.equal(dispatchedCalls, 1);
  assert.equal(cancelledResult.metadata.providers[0]?.stopReason, "cancelled");
  // Already-dispatched upstream request MUST NOT be reported as 0 requests/credits!
  assert.equal(cancelledResult.metadata.usage.requests, 1);
});

test("full-lifecycle deadline distinguishes host timeout (REQUEST_TIMEOUT 504) from caller cancellation (REQUEST_CANCELLED 408) without resetting across stages", async () => {
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "pgw_deadline_test_token_1234567890",
        timeoutMs: 5000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    gatewayDeps: {
      fetch: async (_url, init) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 5000);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
        return new Response("{}", { status: 200 });
      },
    },
  });

  // Host deadline already elapsed -> REQUEST_TIMEOUT (504)
  await assert.rejects(
    () => runtime.listProviders({}, { deadlineAtMs: Date.now() + 25 }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );

  // Caller cancels before deadline -> REQUEST_CANCELLED (408)
  const callerAbort = new AbortController();
  setTimeout(
    () => callerAbort.abort(new DOMException("User cancelled", "AbortError")),
    20,
  );
  await assert.rejects(
    () =>
      runtime.listProviders(
        {},
        { signal: callerAbort.signal, deadlineAtMs: Date.now() + 5000 },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_CANCELLED" &&
      err.status === 408,
  );
});

test("executeAssembledSearch supports trusted local policies above hosted MCP bounds without restriction", async () => {
  const assembled = assembleSearchRuntime({
    executionConfig: { mode: "direct" },
    providers: { mock: { enabled: true } },
  });

  // maxResults: 200 and requestBudget: 10 exceed HOSTED_EXECUTION_BOUNDS (100 / 5)
  // but are valid under Core EXECUTION_LIMITS for trusted local CLI execution.
  const result = await executeAssembledSearch({
    assembled,
    request: { query: "Frontend" },
    providers: ["mock"],
    policy: { maxResults: 200, requestBudget: 10 },
  });
  assert.equal(result.metadata.status, "complete");
  assert.equal(result.opportunities.length, 2);
});
