import assert from "node:assert/strict";
import test from "node:test";
import { createAgentRuntime } from "../dist/index.js";
import { makeGatewayCapabilities } from "./v033-projections-capabilities-timeouts-helpers.mjs";

test("v0.3.3 Workstreams B & E: provider timeout overrides, Gateway capability intersection, and mock unauthorized discovery summary", async () => {
  const gatewayCaps = makeGatewayCapabilities();
  const runtime = createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.com",
        token: "gw_token_placeholder_12345678",
        timeoutMs: 20_000,
        maxResponseBytes: 2 * 1024 * 1024,
      },
    },
    availableExecutionModes: ["gateway"],
  });

  const ctx = { gatewayCapabilities: gatewayCaps };
  const caps = runtime.getCapabilities(ctx);
  assert.deepEqual(caps.responseProjections, ["compact", "standard", "full"]);
  assert.deepEqual(
    caps.recommendedResponseByteBudgets,
    [8_192, 16_384, 32_768, 65_536],
  );
  assert.equal(caps.limits.hostBounds.providerMaxTimeoutMs?.serpapi, 20_000);
  assert.equal(caps.limits.hostBounds.maxTimeoutMs, 10_000);

  // listProviders clearly classifies mock as unauthorized testing-only fixture and lists selectable search providers
  const listed = await runtime.listProviders({}, ctx);
  assert.ok(listed.summary);
  assert.deepEqual(listed.summary.selectableSearchProviders.sort(), [
    "exa",
    "jobo",
    "jobspipe",
    "serpapi",
  ]);
  assert.ok(listed.summary.requiresConfigProviders.includes("greenhouse"));
  assert.ok(listed.summary.unauthorizedProviders.includes("mock"));
  assert.equal(
    listed.summary.selectableSearchProviders.includes("mock"),
    false,
  );

  const mockEntry = listed.providers.find((p) => p.id === "mock");
  assert.equal(mockEntry?.status, "unauthorized");
  assert.equal(mockEntry?.reasonCode, "principal-unauthorized");
  assert.equal(mockEntry?.fixture, true);
  assert.match(mockEntry?.reason ?? "", /testing-only fixture/i);

  // SerpApi gets default 18s provider timeout (within 20s ceiling), while jobo stays at 8s/10s ceiling
  const serpVal = await runtime.validateRequest(
    {
      query: "Rust Engineer",
      providers: ["serpapi", "jobo"],
      response: { projection: "compact", maxResponseBytes: 16_384 },
    },
    ctx,
  );
  assert.equal(serpVal.valid, true);
  assert.equal(serpVal.effectiveLimits?.providerTimeouts?.serpapi, 18_000);
  assert.equal(serpVal.effectiveLimits?.providerTimeouts?.jobo, undefined);
  assert.equal(serpVal.effectiveLimits?.projection, "compact");
  assert.equal(serpVal.effectiveLimits?.maxResponseBytes, 16_384);

  // Explicit serpapi override 20000 allowed; 25000 rejected; jobo 15000 rejected
  const serpMaxOk = await runtime.validateRequest(
    {
      query: "Rust Engineer",
      providers: ["serpapi"],
      execution: { providerTimeouts: { serpapi: 20_000 } },
    },
    ctx,
  );
  assert.equal(serpMaxOk.valid, true);

  const joboTooHigh = await runtime.validateRequest(
    {
      query: "Rust Engineer",
      providers: ["jobo"],
      execution: { providerTimeouts: { jobo: 15_000 } },
    },
    ctx,
  );
  assert.equal(joboTooHigh.valid, false);
  assert.ok(
    joboTooHigh.issues.some(
      (i) =>
        i.code === "limit-exceeded" &&
        i.path === "execution.providerTimeouts.jobo",
    ),
  );
});
