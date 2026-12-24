import assert from "node:assert/strict";
import test from "node:test";
import {
  GatewayClient,
  GatewayClientError,
  createGatewaySearchProvider,
} from "../dist/index.js";
import { TOKEN, jsonResponse } from "./client-helpers.mjs";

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
