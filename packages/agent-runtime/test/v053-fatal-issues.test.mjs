import assert from "node:assert/strict";
import test from "node:test";
import { AgentRuntimeError } from "../dist/index.js";
import {
  makeGatewayCaps,
  makeMockExecuteResponse,
  makeGatewayRuntime,
} from "./v053-premerge-hardening-helpers.mjs";

test("P1 repro: incompatible Gateway contract aborts search before dispatch (preloaded and discovered)", async () => {
  const incompatibleCaps = makeGatewayCaps({ contractVersion: "2.0.0" });
  let executeCalls = 0;
  const runtime = makeGatewayRuntime(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities") return Response.json(incompatibleCaps);
    executeCalls++;
    return makeMockExecuteResponse("req-p1-fatal");
  });

  // Preloaded incompatible contract (explicit non-profile search)
  const validation = await runtime.validateRequest(
    { query: "Frontend", providers: ["mock"] },
    { gatewayCapabilities: incompatibleCaps },
  );
  assert.equal(validation.valid, false);
  assert.ok(validation.issues.some((i) => i.code === "protocol-incompatible"));

  await assert.rejects(
    () =>
      runtime.search(
        { query: "Frontend", providers: ["mock"] },
        { gatewayCapabilities: incompatibleCaps },
      ),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "PROTOCOL_INCOMPATIBLE" &&
      err.status === 409,
  );
  assert.equal(executeCalls, 0);

  // Discovered incompatible contract (profile search)
  await assert.rejects(
    () => runtime.search({ query: "Frontend", profile: "quick" }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "PROTOCOL_INCOMPATIBLE" &&
      err.status === 409,
  );
  assert.equal(executeCalls, 0);

  // Discovered incompatible contract lacking allowedProfiles also reports PROTOCOL_INCOMPATIBLE (not AUTHORIZATION_FAILED)
  const noProfilesIncompat = makeGatewayCaps({
    contractVersion: "2.0.0",
    allowedProfiles: undefined,
  });
  const noProfRuntime = makeGatewayRuntime(async (url) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities")
      return Response.json(noProfilesIncompat);
    executeCalls++;
    return makeMockExecuteResponse("req-p1-fatal-noprof");
  });
  const noProfVal = await noProfRuntime.validateRequest({
    query: "Frontend",
    profile: "quick",
  });
  assert.equal(noProfVal.valid, false);
  assert.equal(noProfVal.validationScope.gateway, true);
  assert.equal(noProfVal.issues[0]?.code, "protocol-incompatible");
  assert.equal(noProfVal.gatewayCompatibility?.compatible, false);
  await assert.rejects(
    () => noProfRuntime.search({ query: "Frontend", profile: "quick" }),
    (err) =>
      err instanceof AgentRuntimeError &&
      err.code === "PROTOCOL_INCOMPATIBLE" &&
      err.status === 409,
  );
  assert.equal(executeCalls, 0);
});

test("P1 fatal issues: contract versions (1.2.0, 1.3.0, missing baseline), profile authz matrix, explicit partial failures, invalid options/plans, and non-fatal warnings", async () => {
  // Compatible 1.2.0, additive minor 1.3.0, and missing contractVersion (baseline 1.0.0)
  for (const contractVersion of ["1.2.0", "1.3.0", undefined]) {
    const caps = makeGatewayCaps(
      contractVersion === undefined ? {} : { contractVersion },
    );
    if (contractVersion === undefined) delete caps.contractVersion;
    let execs = 0;
    const rt = makeGatewayRuntime(async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === "/v1/capabilities") return Response.json(caps);
      execs++;
      return makeMockExecuteResponse("req-compat-ok");
    });
    const res = await rt.search(
      { query: "Frontend", profile: "quick" },
      { gatewayCapabilities: caps },
    );
    assert.equal(res.metadata.status, "complete");
    assert.equal(execs, 1);
  }

  // Authorized profile, unauthorized explicit profile provider, disabled explicit profile provider, mixed selection
  const matrixCaps = makeGatewayCaps({
    providers: [
      {
        id: "mock",
        category: "fixture",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: false,
        fixture: true,
        quotaUnits: { search: 1 },
      },
      {
        id: "jobo",
        category: "job-search",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: false,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { search: 1 },
        unavailableReason: "Disabled in test Gateway.",
      },
    ],
  });
  let matrixExecs = 0;
  let matrixCapCalls = 0;
  const matrixRuntime = makeGatewayRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") {
      matrixCapCalls++;
      return Response.json(matrixCaps);
    }
    matrixExecs++;
    if (p === "/v1/providers/exa/execute") {
      return Response.json(
        {
          requestId: "req-exa-unauth",
          error: {
            code: "AUTHORIZATION_FAILED",
            message: "exa unauthorized",
            retryable: false,
            source: "gateway",
            provider: "exa",
            usage: { upstreamDispatched: false, requests: 0 },
          },
        },
        { status: 403 },
      );
    }
    return makeMockExecuteResponse("req-matrix-mock");
  });

  // Authorized profile search
  const authProfile = await matrixRuntime.search(
    { query: "Frontend", profile: "quick", providers: ["mock"] },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(authProfile.metadata.status, "complete");
  assert.equal(matrixExecs, 1);

  // Unauthorized explicit profile provider -> 0 execute calls
  matrixExecs = 0;
  await assert.rejects(
    () =>
      matrixRuntime.search(
        { query: "Frontend", profile: "quick", providers: ["exa"] },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Disabled explicit profile provider -> 0 execute calls
  await assert.rejects(
    () =>
      matrixRuntime.search(
        { query: "Frontend", profile: "quick", providers: ["jobo"] },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Mixed authorized + unauthorized profile selection -> 0 execute calls
  await assert.rejects(
    () =>
      matrixRuntime.search(
        { query: "Frontend", profile: "standard", providers: ["mock", "exa"] },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Explicit non-profile search preserves partial provider failure semantics (no unconditional /v1/capabilities)
  matrixCapCalls = 0;
  const partialRes = await matrixRuntime.search(
    { query: "Frontend", providers: ["mock", "exa"] },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(partialRes.metadata.status, "partial");
  assert.equal(matrixCapCalls, 0);
  assert.equal(matrixExecs, 2);

  // Invalid provider options abort before dispatch with INVALID_INPUT
  matrixExecs = 0;
  await assert.rejects(
    () =>
      matrixRuntime.search(
        {
          query: "Frontend",
          providers: ["greenhouse"],
        },
        { gatewayCapabilities: matrixCaps },
      ),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Invalid execution plan (e.g., exa scopeStrategy="per-scope" with empty scopes) rejected with INVALID_INPUT before dispatch
  const planRuntime = makeGatewayRuntime(async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/v1/capabilities") return Response.json(matrixCaps);
    matrixExecs++;
    return makeMockExecuteResponse("req-plan");
  });
  await assert.rejects(
    () =>
      planRuntime.search({
        query: "Frontend",
        providers: ["exa"],
        providerOptions: {
          exa: { scopeStrategy: "per-scope", scopes: [] },
        },
      }),
    (err) => err instanceof AgentRuntimeError && err.code === "INVALID_INPUT",
  );
  assert.equal(matrixExecs, 0);

  // Non-fatal budget warnings (timeoutMs > deadlineMs / scope-budget-shortfall) still allow execution
  const warningVal = await matrixRuntime.validateRequest(
    {
      query: "Frontend",
      providers: ["mock"],
      execution: { timeoutMs: 2_000, deadlineMs: 1_000 },
    },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(warningVal.valid, true);
  assert.ok(warningVal.issues.some((i) => i.code === "budget-conflict"));
  const warningSearch = await matrixRuntime.search(
    {
      query: "Frontend",
      providers: ["mock"],
      execution: { timeoutMs: 2_000, deadlineMs: 1_000 },
    },
    { gatewayCapabilities: matrixCaps },
  );
  assert.equal(warningSearch.metadata.status, "complete");
  assert.equal(matrixExecs, 1);
});
