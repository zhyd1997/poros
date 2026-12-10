import assert from "node:assert/strict";
import test from "node:test";
import {
  GATEWAY_API_VERSION,
  GATEWAY_CONTRACT_BASELINE,
  GATEWAY_CONTRACT_COMPATIBILITY_MATRIX,
  GATEWAY_CONTRACT_MIN_REQUIRED,
  GATEWAY_CONTRACT_VERSION,
  GATEWAY_ERROR_CODES,
  capabilitiesResponseSchema,
  gatewayErrorHttpStatus,
  healthResponseSchema,
  isGatewayContractCompatible,
  mcpHealthResponseSchema,
  resolveGatewayContractVersion,
  resolveServiceIdentity,
} from "../dist/index.js";

test("contract version helpers treat missing server metadata as baseline 1.0.0", () => {
  assert.equal(resolveGatewayContractVersion(undefined), GATEWAY_CONTRACT_BASELINE);
  assert.equal(resolveGatewayContractVersion(null), GATEWAY_CONTRACT_BASELINE);
  assert.equal(resolveGatewayContractVersion("not-a-version"), GATEWAY_CONTRACT_BASELINE);
  assert.equal(
    resolveGatewayContractVersion(GATEWAY_CONTRACT_VERSION),
    GATEWAY_CONTRACT_VERSION,
  );
});

test("compatibility matrix covers adjacent rolling upgrades and unsupported majors", () => {
  for (const row of GATEWAY_CONTRACT_COMPATIBILITY_MATRIX) {
    const result = isGatewayContractCompatible({
      clientMinContractVersion: row.clientMinContractVersion,
      serverContractVersion: row.serverContractVersion,
    });
    assert.equal(
      result.compatible,
      row.compatible,
      `${row.id}: expected compatible=${row.compatible}, got ${JSON.stringify(result)}`,
    );
  }

  // New MCP (min required baseline) remains compatible with additive 1.1 Gateway.
  assert.equal(
    isGatewayContractCompatible({
      clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
      serverContractVersion: GATEWAY_CONTRACT_VERSION,
    }).compatible,
    true,
  );
});

test("health and capabilities schemas accept additive identity fields and reject secrets-like keys", () => {
  const health = healthResponseSchema.parse({
    status: "ok",
    apiVersion: GATEWAY_API_VERSION,
    service: "poros-gateway",
    appVersion: "0.3.4",
    contractVersion: GATEWAY_CONTRACT_VERSION,
    gitSha: "abcdef1",
    buildId: "local-dev",
  });
  assert.equal(health.contractVersion, GATEWAY_CONTRACT_VERSION);

  const legacyHealth = healthResponseSchema.parse({
    status: "ok",
    apiVersion: GATEWAY_API_VERSION,
  });
  assert.equal(legacyHealth.service, undefined);

  const mcpHealth = mcpHealthResponseSchema.parse({
    status: "ok",
    service: "poros-mcp",
    version: "0.3.4",
    appVersion: "0.3.4",
    contractVersion: GATEWAY_CONTRACT_VERSION,
  });
  assert.equal(mcpHealth.version, "0.3.4");

  const caps = capabilitiesResponseSchema.parse({
    apiVersion: GATEWAY_API_VERSION,
    principalId: "agent-1",
    providers: [],
    limits: {
      maxRequestBodyBytes: 1024,
      maxResponseBodyBytes: 2048,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
    },
    contractVersion: GATEWAY_CONTRACT_VERSION,
    appVersion: "0.3.4",
    service: "poros-gateway",
  });
  assert.equal(caps.contractVersion, GATEWAY_CONTRACT_VERSION);

  assert.equal(
    capabilitiesResponseSchema.safeParse({
      ...caps,
      secretsStoreId: "should-not-appear",
    }).success,
    false,
  );
});

test("PROTOCOL_INCOMPATIBLE is a first-class non-retryable Gateway error", () => {
  assert.ok(GATEWAY_ERROR_CODES.includes("PROTOCOL_INCOMPATIBLE"));
  assert.equal(gatewayErrorHttpStatus("PROTOCOL_INCOMPATIBLE"), 409);
});

test("resolveServiceIdentity omits inventing git/build/worker ids", () => {
  const local = resolveServiceIdentity(
    {},
    { service: "poros-gateway", appVersion: "0.3.4" },
  );
  assert.equal(local.service, "poros-gateway");
  assert.equal(local.appVersion, "0.3.4");
  assert.equal(local.contractVersion, GATEWAY_CONTRACT_VERSION);
  assert.equal(local.gitSha, undefined);
  assert.equal(local.workerVersionId, undefined);

  const withMeta = resolveServiceIdentity(
    {
      POROS_GIT_SHA: "deadbeefcafebabe",
      POROS_BUILD_ID: "run-123",
      CF_VERSION_METADATA: { id: "version-uuid-1" },
    },
    { service: "poros-gateway", appVersion: "0.3.4" },
  );
  assert.equal(withMeta.gitSha, "deadbeefcafebabe");
  assert.equal(withMeta.buildId, "run-123");
  assert.equal(withMeta.workerVersionId, "version-uuid-1");
});
