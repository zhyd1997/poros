import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderRegistry,
  SearchEngine,
  getSearchableContent,
  jobOpportunitySchema,
} from "@workspace/core";
import {
  GatewayClient,
  GatewayClientError,
  GatewayConfigError,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
  validateGatewayClientConfig,
} from "../dist/index.js";

const TOKEN = "pgw_test_token_0123456789abcdef";

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function sampleJob(provider = "exa", id = "1") {
  return jobOpportunitySchema.parse({
    title: "Senior Frontend Engineer",
    company: "Poros",
    excerpt: "Short excerpt",
    locations: ["Remote"],
    remoteEligible: true,
    employmentTypes: ["full-time"],
    salary: null,
    requiredSkills: ["TypeScript"],
    publishedAt: "2026-01-01T00:00:00Z",
    applicationUrl: "https://example.invalid/jobs/" + id,
    visaSponsorship: null,
    timezones: null,
    seniority: "senior",
    sources: [
      {
        provider,
        url: "https://example.invalid/jobs/" + id,
        postingId: id,
        retrievedAt: "2026-01-01T00:00:00Z",
        evidence: [],
      },
    ],
  });
}

test("validateGatewayClientConfig enforces HTTPS in production and explicit opt-in for loopback HTTP", () => {
  const https = validateGatewayClientConfig({
    baseUrl: "https://gateway.example.com/",
    token: TOKEN,
  });
  assert.equal(https.baseUrl, "https://gateway.example.com");

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "http://gateway.example.com",
        token: TOKEN,
        allowInsecureLocalhost: true,
      }),
    GatewayConfigError,
  );

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "http://127.0.0.1:8787",
        token: TOKEN,
      }),
    GatewayConfigError,
  );

  const local = validateGatewayClientConfig({
    baseUrl: "http://127.0.0.1:8787/",
    token: TOKEN,
    allowInsecureLocalhost: true,
  });
  assert.equal(local.baseUrl, "http://127.0.0.1:8787");

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "https://user:pass@gateway.example.com",
        token: TOKEN,
      }),
    GatewayConfigError,
  );

  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "https://gateway.example.com",
        token: "bad token with spaces",
      }),
    GatewayConfigError,
  );
});

test("GatewayClient rejects 3xx redirects without forwarding Bearer token and redacts token from errors", async () => {
  const seen = [];
  const client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async (url, init) => {
        seen.push({ url, init });
        return new Response(null, {
          status: 302,
          headers: { Location: "https://evil.invalid/steal" },
        });
      },
    },
  );

  await assert.rejects(
    () => client.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "UPSTREAM_FAILURE" &&
      !err.message.includes(TOKEN),
  );
  assert.equal(seen.length, 1);
  assert.equal(seen[0].init.redirect, "manual");
  assert.equal(seen[0].init.credentials, "omit");

  // Error message leaking token is redacted
  const leakingClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        jsonResponse(
          {
            requestId: "req-err",
            error: {
              code: "AUTHENTICATION_FAILED",
              message: "Bad token " + TOKEN,
              retryable: false,
            },
          },
          401,
        ),
    },
  );
  await assert.rejects(
    () => leakingClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "AUTHENTICATION_FAILED" &&
      !err.message.includes(TOKEN) &&
      err.message.includes("[REDACTED]"),
  );
});

test("GatewayClient restores searchableContents and integrates with SearchEngine and error mapping", async () => {
  const calls = [];
  const client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        const payload = JSON.parse(String(init.body));
        if (String(url).endsWith("/providers/exa/execute")) {
          return jsonResponse({
            requestId: "req-exa-1",
            provider: "exa",
            operation: "search",
            data: {
              opportunities: [sampleJob("exa", "1")],
              nextCursor: null,
              errors: [],
              usage: {
                requests: 1,
                retries: 0,
                modelInvocations: 0,
                inputTokens: null,
                outputTokens: null,
                reportedCost: null,
                estimatedCost: {
                  amount: 0.005,
                  currency: "USD",
                  basis: "Exa costDollars.total",
                },
              },
              searchableContents: {
                0: "Long description mentioning WebAssembly beyond the short excerpt.",
              },
            },
            metadata: { durationMs: 35, quotaUnits: 1 },
          });
        }
        if (String(url).endsWith("/providers/jobo/execute")) {
          return jsonResponse(
            {
              requestId: "req-jobo-1",
              error: {
                code: "QUOTA_EXCEEDED",
                message: "Daily quota exceeded.",
                retryable: false,
                retryAfterMs: 3600000,
              },
            },
            429,
            { "Retry-After": "3600" },
          );
        }
        if (
          String(url).endsWith("/providers/openai-compatible/execute") &&
          payload.operation === "expand"
        ) {
          return jsonResponse({
            requestId: "req-llm-1",
            provider: "openai-compatible",
            operation: "expand",
            data: {
              queries: ["UI Systems Engineer"],
              usage: { inputTokens: 12, outputTokens: 8 },
            },
            metadata: { durationMs: 40, quotaUnits: 2 },
          });
        }
        return jsonResponse({}, 404);
      },
    },
  );

  const rawExec = await client.executeSearch("exa", {
    operation: "search",
    input: {
      query: { text: "Frontend", filters: {} },
      cursor: null,
      limit: 10,
    },
  });
  assert.equal(
    getSearchableContent(rawExec.data.opportunities[0]),
    "Long description mentioning WebAssembly beyond the short excerpt.",
  );
  assert.equal(rawExec.data.searchableContents, undefined);

  // Full SearchEngine run: keyword filter hits searchableContent beyond excerpt,
  // while quota-exceeded provider isolates cleanly as partial failure.
  const registry = new ProviderRegistry();
  registry.register(
    createGatewaySearchProvider({
      id: "exa",
      capabilities: { pagination: false, filters: [] },
      client,
    }),
  );
  registry.register(
    createGatewaySearchProvider({
      id: "jobo",
      capabilities: { pagination: true, filters: [] },
      client,
    }),
  );
  const expander = createGatewayQueryExpander(client);
  const engine = new SearchEngine(registry, undefined, [expander]);
  const result = await engine.search(
    {
      query: "Frontend",
      filters: { includeKeywords: ["WebAssembly"] },
    },
    {
      providers: ["exa", "jobo"],
      llm: { provider: "openai-compatible", model: "gpt-4o-mini" },
    },
  );

  assert.equal(result.metadata.status, "partial");
  assert.equal(result.opportunities.length, 1);
  assert.equal(result.metadata.expansion?.status, "expanded");
  assert.ok(
    result.errors.some(
      (e) => e.provider === "jobo" && e.code === "rate-limited",
    ),
  );
  // Pre-dispatch QUOTA_EXCEEDED must not fabricate upstream requests
  const joboExec = result.metadata.providers.find((p) => p.provider === "jobo");
  assert.equal(joboExec?.usage.requests, 0);
});

test("P0: GatewayClient enforces single deadline before headers even on non-cooperative transport without retries", async () => {
  let calls = 0;
  let lateCancelled = false;
  const client = new GatewayClient(
    {
      baseUrl: "https://gateway.example.com",
      token: TOKEN,
      timeoutMs: 120,
    },
    {
      fetch: async () => {
        calls++;
        // Intentionally ignore AbortSignal to prove client does not rely solely on cooperative transport.
        return await new Promise((resolve) => {
          setTimeout(() => {
            const lateBody = new ReadableStream({
              cancel() {
                lateCancelled = true;
              },
            });
            resolve(new Response(lateBody, { status: 200 }));
          }, 220);
        });
      },
    },
  );

  const started = performance.now();
  await assert.rejects(
    () => client.health(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "PROVIDER_TIMEOUT" &&
      err.status === 504 &&
      err.retryable === true,
  );
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 220, `Expected timeout near 120ms, took ${elapsed}ms`);
  assert.equal(calls, 1, "GatewayClient must not automatically retry");

  // Wait for late response to settle and confirm its body is disposed cleanly.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(lateCancelled, true);
});

test("P0: GatewayClient times out on stalled response body after headers are received and cancels stream", async () => {
  let streamCancelled = false;
  const client = new GatewayClient(
    {
      baseUrl: "https://gateway.example.com",
      token: TOKEN,
      timeoutMs: 120,
    },
    {
      fetch: async () => {
        // Headers resolve immediately, body stalls forever ignoring AbortSignal.
        const stalledBody = new ReadableStream({
          start() {},
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(stalledBody, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  );

  const started = performance.now();
  await assert.rejects(
    () => client.health(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "PROVIDER_TIMEOUT" &&
      err.status === 504,
  );
  const elapsed = performance.now() - started;
  assert.ok(
    elapsed < 260,
    `Expected stalled body timeout near 120ms, took ${elapsed}ms`,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamCancelled, true);
});

test("P0: GatewayClient times out on slowly streamed success body exceeding the single deadline", async () => {
  let streamCancelled = false;
  const timers = [];
  const client = new GatewayClient(
    {
      baseUrl: "https://gateway.example.com",
      token: TOKEN,
      timeoutMs: 140,
    },
    {
      fetch: async () => {
        const encoder = new TextEncoder();
        const chunks = ['{"status":', '"ok",', '"apiVersion":', '"v1"}'];
        let index = 0;
        const body = new ReadableStream({
          pull(controller) {
            return new Promise((resolve) => {
              const t = setTimeout(() => {
                if (index < chunks.length) {
                  controller.enqueue(encoder.encode(chunks[index++]));
                } else {
                  controller.close();
                }
                resolve();
              }, 60);
              timers.push(t);
            });
          },
          cancel() {
            streamCancelled = true;
            for (const t of timers) clearTimeout(t);
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  );

  await assert.rejects(
    () => client.health(),
    (err) =>
      err instanceof GatewayClientError && err.code === "PROVIDER_TIMEOUT",
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamCancelled, true);
  for (const t of timers) clearTimeout(t);
});

test("P0: GatewayClient times out on slowly streamed error body exceeding the deadline", async () => {
  let streamCancelled = false;
  const timers = [];
  const client = new GatewayClient(
    {
      baseUrl: "https://gateway.example.com",
      token: TOKEN,
      timeoutMs: 120,
    },
    {
      fetch: async () => {
        const encoder = new TextEncoder();
        const body = new ReadableStream({
          pull(controller) {
            return new Promise((resolve) => {
              const t = setTimeout(() => {
                controller.enqueue(encoder.encode('{"requestId":"r1"'));
                resolve();
              }, 80);
              timers.push(t);
            });
          },
          cancel() {
            streamCancelled = true;
            for (const t of timers) clearTimeout(t);
          },
        });
        return new Response(body, {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  );

  await assert.rejects(
    () => client.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "PROVIDER_TIMEOUT" &&
      err.status === 504,
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamCancelled, true);
  for (const t of timers) clearTimeout(t);
});

test("P0: GatewayClient distinguishes caller cancellation before dispatch and during body consumption from timeout", async () => {
  let fetchCalled = false;
  const preAbortController = new AbortController();
  const customReason = new Error("caller-cancelled-before");
  preAbortController.abort(customReason);

  const client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN, timeoutMs: 2000 },
    {
      fetch: async () => {
        fetchCalled = true;
        return jsonResponse({ status: "ok", apiVersion: "v1" });
      },
    },
  );

  await assert.rejects(
    () => client.health(preAbortController.signal),
    (err) => err === customReason && !(err instanceof GatewayClientError),
  );
  assert.equal(fetchCalled, false);

  // Caller cancellation during stalled body read
  let streamCancelled = false;
  const midAbortController = new AbortController();
  const midReason = new Error("caller-cancelled-mid-body");

  const streamingClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN, timeoutMs: 5000 },
    {
      fetch: async () => {
        const encoder = new TextEncoder();
        let sentFirst = false;
        const body = new ReadableStream({
          pull(controller) {
            if (!sentFirst) {
              sentFirst = true;
              controller.enqueue(encoder.encode('{"status":'));
              setTimeout(() => midAbortController.abort(midReason), 25);
              return;
            }
            // Stall forever on second chunk
            return new Promise(() => {});
          },
          cancel() {
            streamCancelled = true;
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  );

  await assert.rejects(
    () => streamingClient.health(midAbortController.signal),
    (err) => err === midReason && !(err instanceof GatewayClientError),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(streamCancelled, true);
});

test("P0: GatewayClient enforces response size ceiling, succeeds within deadline, and cleans up streams", async () => {
  let oversizedCancelled = false;
  const client = new GatewayClient(
    {
      baseUrl: "https://gateway.example.com",
      token: TOKEN,
      timeoutMs: 1000,
      maxResponseBytes: 4096,
    },
    {
      fetch: async (url) => {
        if (String(url).endsWith("/health")) {
          const encoder = new TextEncoder();
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('{"status":"ok",'));
              controller.enqueue(encoder.encode('"apiVersion":"v1"}'));
              controller.close();
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const oversizedBody = new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(2048).fill(65));
          },
          cancel() {
            oversizedCancelled = true;
          },
        });
        return new Response(oversizedBody, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    },
  );

  // Chunked success within deadline
  const health = await client.health();
  assert.deepEqual(health, { status: "ok", apiVersion: "v1" });

  // Oversized response fails with UPSTREAM_INVALID_RESPONSE and cancels reader
  await assert.rejects(
    () => client.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "UPSTREAM_INVALID_RESPONSE" &&
      err.status === 502,
  );
  assert.equal(oversizedCancelled, true);
});

test("P1: Gateway executor reconstructs accurate usage from structured error envelopes without fabricating pre-dispatch requests", async () => {
  const responses = [
    // Pre-dispatch quota exhaustion -> 0 upstream requests
    jsonResponse(
      {
        requestId: "r-quota",
        error: {
          code: "QUOTA_EXCEEDED",
          message: "Daily quota exceeded.",
          retryable: false,
          retryAfterMs: 1000,
          source: "gateway",
          provider: "exa",
          scope: "ats",
          usage: { upstreamDispatched: false, requests: 0 },
        },
      },
      429,
    ),
    // Upstream HTTP 402 credit exhaustion -> 1 upstream request, non-retryable rate-limited
    jsonResponse(
      {
        requestId: "r-credit",
        error: {
          code: "UPSTREAM_CREDIT_EXHAUSTED",
          message: "Upstream credits exhausted.",
          retryable: false,
          source: "upstream",
          provider: "exa",
          scope: "ats",
          usage: { upstreamDispatched: true, requests: 1, retries: 0 },
        },
      },
      502,
    ),
    // Upstream invalid JSON -> 1 upstream request, invalid-response
    jsonResponse(
      {
        requestId: "r-invalid",
        error: {
          code: "UPSTREAM_INVALID_RESPONSE",
          message: "Upstream returned invalid JSON.",
          retryable: false,
          source: "upstream",
          provider: "exa",
          scope: "ats",
          usage: { upstreamDispatched: true, requests: 1, retries: 0 },
        },
      },
      502,
    ),
  ];
  let idx = 0;
  const client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    { fetch: async () => responses[idx++] },
  );
  const provider = createGatewaySearchProvider({
    id: "exa",
    capabilities: { pagination: false, filters: [] },
    client,
  });

  const quotaPage = await provider.searchPage(
    { text: "Engineer", filters: {} },
    {
      cursor: null,
      limit: 10,
      signal: new AbortController().signal,
      unit: { id: "u0", group: "ats" },
    },
  );
  assert.equal(quotaPage.usage.requests, 0);
  assert.equal(quotaPage.errors[0]?.code, "rate-limited");
  assert.equal(quotaPage.errors[0]?.retryable, false);
  assert.equal(quotaPage.errors[0]?.scope, "ats");

  const creditPage = await provider.searchPage(
    { text: "Engineer", filters: {} },
    {
      cursor: null,
      limit: 10,
      signal: new AbortController().signal,
      unit: { id: "u0", group: "ats" },
    },
  );
  assert.equal(creditPage.usage.requests, 1);
  assert.equal(creditPage.errors[0]?.code, "rate-limited");
  assert.equal(creditPage.errors[0]?.retryable, false);

  const invalidPage = await provider.searchPage(
    { text: "Engineer", filters: {} },
    {
      cursor: null,
      limit: 10,
      signal: new AbortController().signal,
      unit: { id: "u0", group: "ats" },
    },
  );
  assert.equal(invalidPage.usage.requests, 1);
  assert.equal(invalidPage.errors[0]?.code, "invalid-response");
  assert.equal(invalidPage.errors[0]?.retryable, false);
});

test("v0.3.2: GatewayClient classifies failure kinds, preserves real upstreamStatus & X-Request-Id, and never fabricates upstreamStatus", async () => {
  // 1. Transport/network error -> failureKind="transport_error", upstreamStatus=undefined, requestId=undefined
  const transportClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () => {
        throw new TypeError("socket hang up with secret " + TOKEN);
      },
    },
  );
  await assert.rejects(
    () => transportClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "PROVIDER_UNAVAILABLE" &&
      err.failureKind === "transport_error" &&
      err.upstreamStatus === undefined &&
      err.requestId === undefined &&
      !err.message.includes(TOKEN),
  );

  // 2. Cloudflare infrastructure error (error code: 1042 plain text, or 522/530, or CF-Ray HTML) -> failureKind="cloudflare_infra_error"
  const cf1042Client = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        new Response("error code: 1042", {
          status: 522,
          headers: { "Content-Type": "text/plain", "CF-Ray": "8abcdef-SJC" },
        }),
    },
  );
  await assert.rejects(
    () => cf1042Client.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "cloudflare_infra_error" &&
      err.upstreamStatus === 522 &&
      err.requestId === undefined &&
      !err.message.includes("1042"),
  );

  const cfHtmlClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        new Response("<html><body>Cloudflare Error</body></html>", {
          status: 503,
          headers: {
            "Content-Type": "text/html",
            "CF-Ray": "8abcdef-LAX",
            Server: "cloudflare",
          },
        }),
    },
  );
  await assert.rejects(
    () => cfHtmlClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "cloudflare_infra_error" &&
      err.upstreamStatus === 503 &&
      err.requestId === undefined,
  );

  // 3. Gateway HTTP error envelope -> failureKind="gateway_http_error", upstreamStatus=503, requestId preserved
  const gwErrClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        new Response(
          JSON.stringify({
            requestId: "gw-req-503",
            error: {
              code: "PROVIDER_UNAVAILABLE",
              message: "Gateway backend unavailable.",
              retryable: true,
              source: "gateway",
              usage: { upstreamDispatched: false, requests: 0 },
            },
          }),
          {
            status: 503,
            headers: {
              "Content-Type": "application/json",
              "X-Request-Id": "gw-req-503",
            },
          },
        ),
    },
  );
  await assert.rejects(
    () => gwErrClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "gateway_http_error" &&
      err.upstreamStatus === 503 &&
      err.requestId === "gw-req-503",
  );

  // 4. Non-JSON 200 response -> failureKind="invalid_gateway_response", upstreamStatus=200, X-Request-Id preserved
  const badJsonClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        new Response("not-json-body", {
          status: 200,
          headers: {
            "Content-Type": "text/plain",
            "X-Request-Id": "gw-req-badjson",
          },
        }),
    },
  );
  await assert.rejects(
    () => badJsonClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "invalid_gateway_response" &&
      err.upstreamStatus === 200 &&
      err.requestId === "gw-req-badjson",
  );

  // 5. Valid JSON failing schema validation -> failureKind="schema_validation_failed", upstreamStatus=200, X-Request-Id preserved
  const badSchemaClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      fetch: async () =>
        new Response(JSON.stringify({ unexpected: true }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": "gw-req-schema",
          },
        }),
    },
  );
  await assert.rejects(
    () => badSchemaClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "schema_validation_failed" &&
      err.upstreamStatus === 200 &&
      err.requestId === "gw-req-schema",
  );

  // 6. Client timeout before headers -> failureKind="timeout", upstreamStatus=undefined
  const timeoutClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN, timeoutMs: 100 },
    {
      fetch: () => new Promise(() => {}),
    },
  );
  await assert.rejects(
    () => timeoutClient.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "timeout" &&
      err.upstreamStatus === undefined &&
      err.requestId === undefined,
  );

  // 7. onResponse hook receives safe X-Request-Id and rejects unsafe header characters
  const metas = [];
  const metaClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      onResponse: (meta) => metas.push(meta),
      fetch: async () =>
        new Response(JSON.stringify({ status: "ok", apiVersion: "v1" }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": "gw-ok-123",
          },
        }),
    },
  );
  await metaClient.health();
  assert.deepEqual(metas, [{ status: 200, requestId: "gw-ok-123" }]);

  const unsafeMeta = [];
  const unsafeHeaderClient = new GatewayClient(
    { baseUrl: "https://gateway.example.com", token: TOKEN },
    {
      onResponse: (meta) => unsafeMeta.push(meta),
      fetch: async () =>
        new Response(JSON.stringify({ status: "ok", apiVersion: "v1" }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "X-Request-Id": "bad header with spaces; drop=1",
          },
        }),
    },
  );
  await unsafeHeaderClient.health();
  assert.deepEqual(unsafeMeta, [{ status: 200 }]);
});
