import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError } from "../dist/index.js";
import {
  makeGatewayRuntime,
  makeTimeoutGatewayCaps,
  makeProviderExecuteResponse,
  makeTimeoutRuntime,
} from "./v053-premerge-hardening-helpers.mjs";

test("P1 provider ceilings: lower Exa ceiling clamps default and explicit global timeouts", async () => {
  const caps = makeTimeoutGatewayCaps({
    providerMaxTimeoutMs: { exa: 2_000, serpapi: 20_000 },
  });
  const { runtime, seen, executeCalls } = makeTimeoutRuntime(caps);
  const ctx = { gatewayCapabilities: caps };

  const defaultVal = await runtime.validateRequest(
    { query: "Frontend", providers: ["exa"] },
    ctx,
  );
  assert.equal(defaultVal.valid, true);
  assert.equal(defaultVal.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(defaultVal.effectiveLimits?.providerTimeouts?.exa, 2_000);
  await runtime.search({ query: "Frontend", providers: ["exa"] }, ctx);
  assert.equal(seen.get("exa")?.input?.timeoutMs, 2_000);

  const explicitHighVal = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 6_000 },
    },
    ctx,
  );
  assert.equal(explicitHighVal.valid, true);
  assert.equal(explicitHighVal.effectiveLimits?.timeoutMs, 6_000);
  assert.equal(explicitHighVal.effectiveLimits?.providerTimeouts?.exa, 2_000);
  await runtime.search(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 6_000 },
    },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 2_000);

  const explicitLowVal = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 1_000 },
    },
    ctx,
  );
  assert.equal(explicitLowVal.valid, true);
  assert.equal(explicitLowVal.effectiveLimits?.timeoutMs, 1_000);
  assert.equal(
    explicitLowVal.effectiveLimits?.providerTimeouts?.exa,
    undefined,
  );
  await runtime.search(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { timeoutMs: 1_000 },
    },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 1_000);

  const explicitProviderVal = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { providerTimeouts: { exa: 1_500 } },
    },
    ctx,
  );
  assert.equal(explicitProviderVal.valid, true);
  assert.equal(
    explicitProviderVal.effectiveLimits?.providerTimeouts?.exa,
    1_500,
  );
  await runtime.search(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { providerTimeouts: { exa: 1_500 } },
    },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 1_500);

  const beforeReject = executeCalls.count;
  const tooHigh = await runtime.validateRequest(
    {
      query: "Frontend",
      providers: ["exa"],
      execution: { providerTimeouts: { exa: 2_500 } },
    },
    ctx,
  );
  assert.equal(tooHigh.valid, false);
  assert.ok(
    tooHigh.issues.some(
      (issue) =>
        issue.code === "limit-exceeded" &&
        issue.path === "execution.providerTimeouts.exa",
    ),
  );
  await assert.rejects(
    () =>
      runtime.search(
        {
          query: "Frontend",
          providers: ["exa"],
          execution: { providerTimeouts: { exa: 2_500 } },
        },
        ctx,
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "LIMIT_EXCEEDED",
  );
  assert.equal(executeCalls.count, beforeReject);
});

test("P1 provider ceilings: global ceilings, SerpApi defaults, and remaining deadlines stay consistent", async () => {
  const unrestrictedCaps = makeTimeoutGatewayCaps();
  const { runtime: unrestrictedRuntime, seen: unrestrictedSeen } =
    makeTimeoutRuntime(unrestrictedCaps);
  const unrestrictedVal = await unrestrictedRuntime.validateRequest(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: unrestrictedCaps },
  );
  assert.equal(unrestrictedVal.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(
    unrestrictedVal.effectiveLimits?.providerTimeouts?.exa,
    undefined,
  );
  await unrestrictedRuntime.search(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: unrestrictedCaps },
  );
  assert.equal(unrestrictedSeen.get("exa")?.input?.timeoutMs, 8_000);

  const globalCapCaps = makeTimeoutGatewayCaps({ maxTimeoutMs: 4_000 });
  const { runtime: globalCapRuntime, seen: globalCapSeen } =
    makeTimeoutRuntime(globalCapCaps);
  const globalCapVal = await globalCapRuntime.validateRequest(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: globalCapCaps },
  );
  assert.equal(globalCapVal.effectiveLimits?.timeoutMs, 4_000);
  await globalCapRuntime.search(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: globalCapCaps },
  );
  assert.equal(globalCapSeen.get("exa")?.input?.timeoutMs, 4_000);

  const serpCaps = makeTimeoutGatewayCaps({
    providerMaxTimeoutMs: { serpapi: 20_000 },
  });
  const { runtime: serpRuntime, seen: serpSeen } = makeTimeoutRuntime(serpCaps);
  const serpDefaultVal = await serpRuntime.validateRequest(
    { query: "Frontend", providers: ["serpapi"] },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpDefaultVal.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(
    serpDefaultVal.effectiveLimits?.providerTimeouts?.serpapi,
    18_000,
  );
  await serpRuntime.search(
    { query: "Frontend", providers: ["serpapi"] },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpSeen.get("serpapi")?.input?.timeoutMs, 18_000);

  const serpExplicitVal = await serpRuntime.validateRequest(
    {
      query: "Frontend",
      providers: ["serpapi"],
      execution: { timeoutMs: 6_000 },
    },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpExplicitVal.effectiveLimits?.timeoutMs, 6_000);
  assert.equal(
    serpExplicitVal.effectiveLimits?.providerTimeouts?.serpapi,
    undefined,
  );
  await serpRuntime.search(
    {
      query: "Frontend",
      providers: ["serpapi"],
      execution: { timeoutMs: 6_000 },
    },
    { gatewayCapabilities: serpCaps },
  );
  assert.equal(serpSeen.get("serpapi")?.input?.timeoutMs, 6_000);

  const nowMs = 1_765_000_000_000;
  const deadlineCaps = makeTimeoutGatewayCaps({
    providerMaxTimeoutMs: { exa: 2_000 },
  });
  let deadlinePayload;
  const deadlineRuntime = makeGatewayRuntime(null, {
    clock: {
      now: () => nowMs,
      monotonic: () => nowMs,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => nowMs,
      fetch: async (_url, init) => {
        deadlinePayload = JSON.parse(String(init?.body));
        return makeProviderExecuteResponse(
          "exa",
          deadlinePayload?.input?.timeoutMs ?? 500,
        );
      },
    },
  });
  await deadlineRuntime.search(
    { query: "Frontend", providers: ["exa"] },
    { gatewayCapabilities: deadlineCaps, deadlineAtMs: nowMs + 500 },
  );
  assert.ok(
    deadlinePayload?.input?.timeoutMs !== undefined &&
      deadlinePayload.input.timeoutMs <= 500,
  );

  let exhaustedCalls = 0;
  const exhaustedRuntime = makeGatewayRuntime(null, {
    clock: {
      now: () => nowMs,
      monotonic: () => nowMs,
      schedule: () => () => {},
    },
    gatewayDeps: {
      now: () => nowMs,
      fetch: async () => {
        exhaustedCalls++;
        return makeProviderExecuteResponse("exa", 2_000);
      },
    },
  });
  await assert.rejects(
    () =>
      exhaustedRuntime.search(
        { query: "Frontend", providers: ["exa"] },
        { gatewayCapabilities: deadlineCaps, deadlineAtMs: nowMs },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "REQUEST_TIMEOUT" &&
      err.status === 504,
  );
  assert.equal(exhaustedCalls, 0);
});

test("P1 provider ceilings: mixed Exa and SerpApi timeouts stay independent", async () => {
  const caps = makeTimeoutGatewayCaps({
    maxTimeoutMs: 10_000,
    providerMaxTimeoutMs: { exa: 2_000, serpapi: 20_000 },
  });
  const { runtime, seen } = makeTimeoutRuntime(caps);
  const ctx = { gatewayCapabilities: caps };

  const validation = await runtime.validateRequest(
    { query: "Frontend", providers: ["exa", "serpapi"] },
    ctx,
  );
  assert.equal(validation.valid, true);
  assert.equal(validation.effectiveLimits?.timeoutMs, 8_000);
  assert.equal(validation.effectiveLimits?.providerTimeouts?.exa, 2_000);
  assert.equal(validation.effectiveLimits?.providerTimeouts?.serpapi, 18_000);

  const result = await runtime.search(
    { query: "Frontend", providers: ["exa", "serpapi"] },
    ctx,
  );
  assert.equal(seen.get("exa")?.input?.timeoutMs, 2_000);
  assert.equal(seen.get("serpapi")?.input?.timeoutMs, 18_000);
  assert.equal(
    result.metadata.providers.find((provider) => provider.provider === "exa")
      ?.timeoutMs,
    2_000,
  );
  assert.equal(
    result.metadata.providers.find(
      (provider) => provider.provider === "serpapi",
    )?.timeoutMs,
    18_000,
  );
});
