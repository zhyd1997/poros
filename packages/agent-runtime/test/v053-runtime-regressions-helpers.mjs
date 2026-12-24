import { createAgentRuntime } from "../dist/index.js";

export function makeGreenhouseGatewayCaps() {
  return {
    apiVersion: "v1",
    contractVersion: "1.2.0",
    principalId: "regression-principal",
    allowedProfiles: ["quick", "standard", "deep"],
    providers: [
      {
        id: "greenhouse",
        category: "ats",
        operations: ["search"],
        capabilities: { pagination: true, filters: [] },
        available: true,
        requiresConfig: true,
        fixture: false,
        quotaUnits: { search: 1 },
      },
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
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
    },
  };
}

export function makeMockExecuteResponse(requestId = "req-mock-op") {
  return Response.json({
    requestId,
    provider: "mock",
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
    metadata: {
      durationMs: 1,
      upstreamDurationMs: 1,
      timeoutMs: 5_000,
      quotaUnits: 1,
    },
  });
}

export function makeGatewayRuntime(fetchImpl, extra = {}) {
  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: "https://gateway.example.invalid",
        token: "pgw_opctx_default_0123456789abcdef",
        timeoutMs: 5_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
    ...extra,
  });
}
