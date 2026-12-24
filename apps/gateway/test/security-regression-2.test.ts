import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createGatewayApp } from "../src/app.js";
import { createStaticCredentialResolver } from "../src/credentials/resolver.js";
import {
  ACTIVE_TOKEN,
  RESTRICTED_TOKEN,
  FIXED_NOW,
  buildPrincipals,
} from "./security-regression-helpers.js";

describe("Gateway Security Regression Suite (v0.5.0) (2)", () => {
  it("enforces principal provider authorization, oversized payload bounds, quota exhaustion, and upstream secret isolation", async () => {
    const secretExaKey = "exa_synthetic_secret_never_leak_9876543210";
    const logs: unknown[] = [];
    const app = createGatewayApp({
      now: FIXED_NOW,
      principalsConfig: await buildPrincipals(),
      credentialResolver: createStaticCredentialResolver({
        exa: { kind: "api-key", values: { apiKey: secretExaKey } },
      }),
      logSink: (entry) => logs.push(entry),
      fetch: async () =>
        new Response(`Upstream error echoing ${secretExaKey}`, {
          status: 500,
          headers: { "Content-Type": "text/plain" },
        }),
    });

    // 1. Disallowed provider returns 403 without executing upstream.
    const forbiddenRes = await app.request(
      "http://gateway.test/v1/providers/exa/execute",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${RESTRICTED_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Frontend" }, limit: 5 },
        }),
      },
      { ...env, GATEWAY_ENABLE_MOCK_PROVIDER: "true" },
    );
    expect(forbiddenRes.status).toBe(403);

    // 2. Oversized payload rejected before JSON parsing (413).
    const hugeBody = JSON.stringify({
      operation: "search",
      input: { query: { text: "A".repeat(128 * 1024) }, limit: 5 },
    });
    const oversizedRes = await app.request(
      "http://gateway.test/v1/providers/mock/execute",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ACTIVE_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: hugeBody,
      },
      { ...env, GATEWAY_ENABLE_MOCK_PROVIDER: "true" },
    );
    expect(oversizedRes.status).toBe(413);

    // 3. Upstream failure echoing credential never leaks credential in client response or structured logs.
    const exaRes = await app.request(
      "http://gateway.test/v1/providers/exa/execute",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${ACTIVE_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          operation: "search",
          input: { query: { text: "Frontend" }, limit: 5 },
        }),
      },
      { ...env, GATEWAY_ENABLE_MOCK_PROVIDER: "true" },
    );
    const exaText = await exaRes.text();
    expect(exaText).not.toContain(secretExaKey);
    expect(JSON.stringify(logs)).not.toContain(secretExaKey);
    expect(JSON.stringify(logs)).not.toContain(ACTIVE_TOKEN);

    // 4. Quota exhaustion (sec-agent-restricted has dailyQuotaUnits: 1).
    const quotaReq = () =>
      app.request(
        "http://gateway.test/v1/providers/mock/execute",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${RESTRICTED_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            operation: "search",
            input: { query: { text: "Frontend" }, limit: 5 },
          }),
        },
        { ...env, GATEWAY_ENABLE_MOCK_PROVIDER: "true" },
      );
    const q1 = await quotaReq();
    expect(q1.status).toBe(200);
    const q2 = await quotaReq();
    expect(q2.status).toBe(429);
  });
});
