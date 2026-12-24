import { createAgentRuntime } from "../dist/index.js";

export function makeGatewayCaps(overrides = {}) {
  return {
    apiVersion: "v1",
    contractVersion: "1.2.0",
    principalId: "hardening-principal",
    allowedProfiles: ["quick", "standard", "deep"],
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
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
    },
    ...overrides,
  };
}

export function makeMockExecuteResponse(
  requestId = "req-hardening-1",
  timeoutMs = 4_000,
) {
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
      timeoutMs,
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
        token: "pgw_hardening_token_0123456789abcdef",
        timeoutMs: 10_000,
        maxResponseBytes: 2_097_152,
      },
    },
    gatewayDeps: { fetch: fetchImpl },
    ...extra,
  });
}

export function makeSearchProviderCap(id, category = "job-search") {
  return {
    id,
    category,
    operations: ["search"],
    capabilities: { pagination: id !== "exa", filters: [] },
    available: true,
    requiresConfig: false,
    fixture: id === "mock",
    quotaUnits: { search: 1 },
  };
}

export function makeTimeoutGatewayCaps(limits = {}) {
  return makeGatewayCaps({
    providers: [
      makeSearchProviderCap("mock", "fixture"),
      makeSearchProviderCap("exa", "web-search"),
      makeSearchProviderCap("serpapi", "web-search"),
    ],
    limits: {
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2_097_152,
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
      ...limits,
    },
  });
}

export function makeProviderExecuteResponse(provider, timeoutMs) {
  return Response.json({
    requestId: `req-${provider}`,
    provider,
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
      timeoutMs,
      quotaUnits: 1,
    },
  });
}

export function makeTimeoutRuntime(caps, extra = {}) {
  const seen = new Map();
  const executeCalls = { count: 0 };
  const runtime = makeGatewayRuntime(async (url, init) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === "/v1/capabilities") return Response.json(caps);
    const match = /^\/v1\/providers\/([^/]+)\/execute$/.exec(pathname);
    const provider = match?.[1] ?? "unknown";
    const payload = JSON.parse(String(init?.body));
    executeCalls.count++;
    seen.set(provider, payload);
    return makeProviderExecuteResponse(
      provider,
      payload?.input?.timeoutMs ?? 8_000,
    );
  }, extra);
  return { runtime, seen, executeCalls };
}
