import assert from "node:assert/strict";
import test from "node:test";
import {
  GATEWAY_API_VERSION,
  buildGatewayOpenApiDocument,
  capabilitiesResponseSchema,
  gatewayExecuteResponseSchema,
  healthResponseSchema,
} from "../dist/index.js";
import { makeJob } from "./contracts-helpers.mjs";

test("OpenAPI 3.1 document is generated from single-source-of-truth schemas", () => {
  const doc = buildGatewayOpenApiDocument();
  assert.equal(doc.openapi, "3.1.0");
  assert.equal(doc.info.version, GATEWAY_API_VERSION);
  assert.ok(doc.paths["/health"]);
  assert.ok(doc.paths["/v1/capabilities"]);
  assert.ok(doc.paths["/v1/providers/{providerId}/execute"]);
  assert.ok(doc.components.schemas.GatewayExecuteRequest);
  assert.ok(doc.components.schemas.GatewayExecuteResponse);
  assert.ok(doc.components.schemas.GatewayErrorEnvelope);
  assert.ok(doc.components.securitySchemes.bearerAuth);

  // Health and capabilities schemas parse canonical payloads
  assert.equal(
    healthResponseSchema.parse({ status: "ok", apiVersion: "v1" }).status,
    "ok",
  );
  assert.equal(
    capabilitiesResponseSchema.parse({
      apiVersion: "v1",
      principalId: "agent-1",
      providers: [
        {
          id: "exa",
          category: "web-search",
          operations: ["search"],
          capabilities: { pagination: false, filters: [] },
          available: true,
          requiresConfig: false,
          fixture: false,
          quotaUnits: { search: 1 },
        },
      ],
      limits: {
        maxRequestBodyBytes: 65536,
        maxResponseBodyBytes: 2097152,
        maxPageSize: 50,
        maxTimeoutMs: 10000,
      },
    }).providers.length,
    1,
  );

  const validResponse = gatewayExecuteResponseSchema.safeParse({
    requestId: "req-1",
    provider: "exa",
    operation: "search",
    data: {
      opportunities: [makeJob()],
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
    metadata: { durationMs: 42, quotaUnits: 1 },
  });
  assert.equal(validResponse.success, true);
});
