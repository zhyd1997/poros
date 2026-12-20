import assert from "node:assert/strict";
import test from "node:test";
import {
  GatewayClient,
  GatewayClientError,
  createGatewayQueryExpander,
  createGatewaySearchProvider,
} from "../dist/index.js";

function makeClient(fetchImpl, overrides = {}) {
  return new GatewayClient(
    {
      baseUrl: "https://gateway.example.test",
      token: "gw-test-token-placeholder",
      timeoutMs: 2_000,
      maxResponseBytes: 4_096,
      ...overrides,
    },
    { fetch: fetchImpl },
  );
}

test("GatewayClient handles stream byte overflow, invalid UTF-8, and malformed envelopes", async () => {
  const bigStream = makeClient(async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(3_000).fill(65));
        controller.enqueue(new Uint8Array(3_000).fill(66));
        controller.close();
      },
    });
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  await assert.rejects(
    () => bigStream.capabilities(),
    (err) => err instanceof GatewayClientError,
  );

  const badUtf8 = makeClient(
    async () =>
      new Response(new Uint8Array([0xff, 0xfe, 0xfd]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  await assert.rejects(
    () => badUtf8.capabilities(),
    (err) => err instanceof GatewayClientError,
  );

  const badJson = makeClient(
    async () =>
      new Response("{broken", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  await assert.rejects(
    () => badJson.health(),
    (err) => err instanceof GatewayClientError,
  );

  const badSchema = makeClient(
    async () =>
      new Response(JSON.stringify({ wrong: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
  );
  await assert.rejects(
    () => badSchema.capabilities(),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "UPSTREAM_INVALID_RESPONSE",
  );
});

test("GatewayClient handles Retry-After, malformed error body, abort, and expander errors", async () => {
  const rateLimited = makeClient(
    async () =>
      new Response("too many", {
        status: 429,
        headers: {
          "Content-Type": "text/plain",
          "Retry-After": "7",
          "X-Request-Id": "req-429",
        },
      }),
  );
  await assert.rejects(
    () => rateLimited.capabilities(),
    (err) => err instanceof GatewayClientError && err.status === 429,
  );

  const structured429 = makeClient(
    async () =>
      new Response(
        JSON.stringify({
          requestId: "req-err",
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: "quota hit",
            retryable: true,
            retryAfterMs: 3000,
            source: "gateway",
          },
        }),
        {
          status: 429,
          headers: { "Content-Type": "application/json" },
        },
      ),
  );
  await assert.rejects(
    () => structured429.capabilities(),
    (err) => err instanceof GatewayClientError && err.code === "RATE_LIMIT_EXCEEDED",
  );

  const abortController = new AbortController();
  abortController.abort(new DOMException("cancel", "AbortError"));
  const aborted = makeClient(async () => {
    throw new Error("should not reach fetch");
  });
  await assert.rejects(
    () => aborted.health(abortController.signal),
    (err) => err instanceof GatewayClientError || err?.name === "AbortError",
  );

  // Transport throws AbortError on timeout
  const timedOut = makeClient(async (_url, init) => {
    await new Promise((_res, rej) => {
      init?.signal?.addEventListener("abort", () =>
        rej(new DOMException("timeout", "AbortError")),
      );
    });
    return new Response("{}");
  }, { timeoutMs: 100 });
  await assert.rejects(
    () => timedOut.health(),
    (err) => err instanceof GatewayClientError,
  );

  // Provider and expander handle error responses cleanly
  const errClient = makeClient(
    async () =>
      new Response(JSON.stringify({ error: { code: "PROVIDER_UNAVAILABLE", message: "down", retryable: true, source: "upstream" } }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
  );
  const expander = createGatewayQueryExpander(errClient, "openai-compatible");
  await assert.rejects(() =>
    expander.expand({
      query: "engineer",
      maxQueries: 2,
      signal: new AbortController().signal,
    }),
  );
  const provider = createGatewaySearchProvider({
    id: "mock",
    capabilities: { supportsKeywordSearch: true, supportsPagination: true },
    client: errClient,
  });
  await assert.rejects(() =>
    provider.searchPage({
      query: "engineer",
      pageSize: 5,
      signal: new AbortController().signal,
    }),
  );
});
