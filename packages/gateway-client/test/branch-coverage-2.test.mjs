import assert from "node:assert/strict";
import test from "node:test";
import { GatewayClientError } from "../dist/index.js";
import { makeClient } from "./branch-coverage-helpers.mjs";

test("GatewayClient rejects invalid execute inputs, mismatched operation payloads, bad health schema, and invalid config", async () => {
  const { validateGatewayClientConfig } = await import("../dist/index.js");
  const token = "pgw_test_token_0123456789abcdef";
  const client = makeClient(
    async (url, init) => {
      if (String(url).includes("/execute")) {
        const payload = JSON.parse(String(init?.body));
        if (payload.operation === "search") {
          return new Response(
            JSON.stringify({
              requestId: "req-expand-1",
              provider: "exa",
              operation: "expand",
              data: { queries: ["UI Engineer"] },
              metadata: { durationMs: 12, quotaUnits: 1 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            requestId: "req-search-1",
            provider: "exa",
            operation: "search",
            data: {
              opportunities: [],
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
            metadata: { durationMs: 12, quotaUnits: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ status: "nope" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
    { token },
  );

  await assert.rejects(
    () =>
      client.execute("NOT A PROVIDER", {
        operation: "search",
        input: {
          query: { text: "Frontend", filters: {} },
          cursor: null,
          limit: 5,
        },
      }),
    (err) =>
      err instanceof GatewayClientError && err.code === "INVALID_REQUEST",
  );
  await assert.rejects(
    () => client.execute("exa", { operation: "search" }),
    (err) =>
      err instanceof GatewayClientError && err.code === "INVALID_REQUEST",
  );
  await assert.rejects(
    () =>
      client.executeSearch("exa", {
        operation: "search",
        input: {
          query: { text: "Frontend", filters: {} },
          cursor: null,
          limit: 5,
        },
      }),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "UPSTREAM_INVALID_RESPONSE",
  );
  await assert.rejects(
    () =>
      client.executeExpand("exa", {
        operation: "expand",
        input: { query: "Frontend", model: "gpt-4o-mini" },
      }),
    (err) =>
      err instanceof GatewayClientError &&
      err.code === "UPSTREAM_INVALID_RESPONSE",
  );
  await assert.rejects(
    () => client.health(),
    (err) =>
      err instanceof GatewayClientError &&
      err.failureKind === "schema_validation_failed",
  );

  assert.throws(() => validateGatewayClientConfig(null), /required/);
  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "https://gateway.example.com",
        token,
        timeoutMs: 50,
      }),
    /timeoutMs/,
  );
  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "https://gateway.example.com",
        token,
        maxResponseBytes: 100,
      }),
    /maxResponseBytes/,
  );
  assert.throws(
    () =>
      validateGatewayClientConfig({
        baseUrl: "ftp://gateway.example.com",
        token,
      }),
    /HTTPS/,
  );
});
