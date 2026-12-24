import assert from "node:assert/strict";
import test from "node:test";
import { GatewayClient, GatewayClientError } from "../dist/index.js";
import { TOKEN, jsonResponse } from "./client-helpers.mjs";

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
