import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError } from "../dist/index.js";
import {
  makeGatewayCaps,
  makeMockExecuteResponse,
  makeGatewayRuntime,
} from "./v053-premerge-hardening-helpers.mjs";

test("P1 repro: effective Gateway timeoutMs and maxPageSize propagate to /execute payload", async () => {
  const caps = makeGatewayCaps({
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 16_384,
      maxPageSize: 15,
      maxTimeoutMs: 4_000,
    },
  });
  const seenPayloads = [];
  const runtime = makeGatewayRuntime(
    async (url, init) => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === "/v1/capabilities") return Response.json(caps);
      seenPayloads.push(JSON.parse(String(init?.body)));
      return makeMockExecuteResponse("req-p1-timeout", 4_000);
    },
    { hostBounds: { maxTimeoutMs: 10_000, maxProviderPageSize: 50 } },
  );

  const validation = await runtime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(validation.valid, true);
  assert.equal(validation.effectiveLimits?.timeoutMs, 4_000);

  await runtime.search({ query: "Frontend", profile: "quick" });
  assert.equal(seenPayloads.length, 1);
  assert.equal(seenPayloads[0]?.input?.timeoutMs, 4_000);
  assert.equal(seenPayloads[0]?.input?.limit, 15);
});

test("P1 bounds: Gateway ceiling higher than host default, host ceiling lower than Gateway, and explicit caller overrides", async () => {
  const highGwCaps = makeGatewayCaps({
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 12_000,
    },
  });
  let seen = [];
  const highGwRuntime = makeGatewayRuntime(
    async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(highGwCaps);
      seen.push(JSON.parse(String(init?.body)));
      return makeMockExecuteResponse("req-high-gw", 8_000);
    },
    { hostBounds: { maxTimeoutMs: 10_000 } },
  );

  // Gateway ceiling > host ceiling: Core default 8000 preserved
  const defaultVal = await highGwRuntime.validateRequest(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: highGwCaps },
  );
  assert.equal(defaultVal.valid, true);
  assert.equal(defaultVal.effectiveLimits?.timeoutMs, 8_000);
  await highGwRuntime.search(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: highGwCaps },
  );
  assert.equal(seen[0]?.input?.timeoutMs, 8_000);

  // Explicit 9000 below host ceiling 10000 and Gateway 12000 succeeds
  await highGwRuntime.search(
    { query: "Frontend", profile: "quick", execution: { timeoutMs: 9_000 } },
    { gatewayCapabilities: highGwCaps },
  );
  assert.equal(seen[1]?.input?.timeoutMs, 9_000);

  // Explicit 11000 above host ceiling 10000 rejected with 0 execute calls
  const countBefore = seen.length;
  await assert.rejects(
    () =>
      highGwRuntime.search(
        {
          query: "Frontend",
          profile: "quick",
          execution: { timeoutMs: 11_000 },
        },
        { gatewayCapabilities: highGwCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(seen.length, countBefore);

  // Host ceiling (3000) lower than Gateway ceiling (6000)
  const midGwCaps = makeGatewayCaps({
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 6_000,
    },
  });
  seen = [];
  const lowHostRuntime = makeGatewayRuntime(
    async (url, init) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(midGwCaps);
      seen.push(JSON.parse(String(init?.body)));
      return makeMockExecuteResponse("req-low-host", 3_000);
    },
    { hostBounds: { maxTimeoutMs: 3_000 } },
  );
  const lowVal = await lowHostRuntime.validateRequest(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: midGwCaps },
  );
  assert.equal(lowVal.effectiveLimits?.timeoutMs, 3_000);
  await lowHostRuntime.search(
    { query: "Frontend", profile: "quick" },
    { gatewayCapabilities: midGwCaps },
  );
  assert.equal(seen[0]?.input?.timeoutMs, 3_000);

  // Explicit caller timeout below both ceilings (2500)
  await lowHostRuntime.search(
    { query: "Frontend", profile: "quick", execution: { timeoutMs: 2_500 } },
    { gatewayCapabilities: midGwCaps },
  );
  assert.equal(seen[1]?.input?.timeoutMs, 2_500);

  // Explicit caller timeout above host ceiling (4000) rejected
  await assert.rejects(
    () =>
      lowHostRuntime.search(
        {
          query: "Frontend",
          profile: "quick",
          execution: { timeoutMs: 4_000 },
        },
        { gatewayCapabilities: midGwCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(seen.length, 2);
});
