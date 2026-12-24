export const COVERAGE_TOKEN = "pgw_coverage_token_0123456789";

export const gatewayErrorCases = [
  ["AUTHENTICATION_FAILED", 401, "AUTHENTICATION_FAILED"],
  ["AUTHORIZATION_FAILED", 403, "AUTHORIZATION_FAILED"],
  ["PROTOCOL_INCOMPATIBLE", 409, "PROTOCOL_INCOMPATIBLE"],
  ["RATE_LIMIT_EXCEEDED", 429, "RATE_LIMIT_EXCEEDED"],
  ["QUOTA_EXCEEDED", 429, "QUOTA_EXCEEDED"],
  ["REQUEST_CANCELLED", 408, "REQUEST_CANCELLED"],
  ["PROVIDER_TIMEOUT", 504, "REQUEST_TIMEOUT"],
  ["PROVIDER_UNAVAILABLE", 503, "GATEWAY_UNAVAILABLE"],
  ["UPSTREAM_UNAVAILABLE", 503, "GATEWAY_UNAVAILABLE"],
  ["UPSTREAM_INVALID_RESPONSE", 502, "EXECUTION_FAILED"],
  ["INTERNAL_ERROR", 500, "EXECUTION_FAILED"],
];

export const skippedPlanSummary = {
  provider: "greenhouse",
  status: "partial",
  stopReason: "budget",
  retrieved: 1,
  valid: 1,
  strategy: "scoped",
  scopes: [
    { scope: "a", status: "complete", stopReason: "exhausted" },
    { scope: "b", status: "skipped", stopReason: "budget" },
    { scope: "c", status: "failed", stopReason: "timeout" },
  ],
  usage: { requests: 1, retries: 0 },
};

export const plainPlanSummary = {
  provider: "exa",
  status: "partial",
  stopReason: "budget",
  retrieved: 1,
  valid: 1,
  strategy: "plain",
  configuredScopes: ["web"],
  plannedUnits: 4,
  executedUnits: 1,
  usage: { requests: 1, retries: 0 },
};

export const diagnosticsFixture = {
  errors: [{ provider: "exa", code: "unauthorized" }, { code: "timeout" }],
  metadata: {
    providers: [
      {
        provider: "mock",
        status: "complete",
        stopReason: "exhausted",
        usage: { requests: 1, retries: 0 },
      },
      {
        provider: "exa",
        status: "failed",
        stopReason: "unauthorized",
        strategy: "scoped",
        scopes: [{ scope: "web", status: "failed", stopReason: "timeout" }],
        usage: { requests: 1, retries: 0 },
      },
      {
        provider: "jobo",
        status: "partial",
        stopReason: "budget",
        usage: { requests: 1, retries: 0 },
      },
    ],
    responseLimit: {
      limited: true,
      maxResponseBytes: 4096,
      returnedCount: 1,
      originalCount: 3,
      omittedCount: 2,
    },
    resultLimit: {
      limited: true,
      maxResults: 1,
      returnedCount: 1,
      totalMatched: 4,
      omittedCount: 3,
    },
  },
};

export function gatewayErrorResponse(gwCode, status, token) {
  return Response.json(
    {
      requestId: "req-err",
      error: {
        code: gwCode,
        message: `upstream ${token}`,
        retryable: gwCode === "RATE_LIMIT_EXCEEDED",
        retryAfterMs: 2000,
        timeoutStage: "upstream_provider",
        source: "gateway",
        usage: { upstreamDispatched: false, requests: 0 },
      },
    },
    { status },
  );
}

export function coverageGatewayConfig(token) {
  return {
    mode: "gateway",
    gateway: {
      baseUrl: "https://gateway.example.com",
      token,
      timeoutMs: 5000,
      maxResponseBytes: 2 * 1024 * 1024,
    },
  };
}
