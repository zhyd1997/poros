import assert from "node:assert/strict";
import test from "node:test";
import { GatewayClient, GatewayClientError } from "../dist/index.js";
import { TOKEN } from "./client-helpers.mjs";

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
