export function makeGatewayCapabilities(overrides = {}) {
  return {
    apiVersion: "v1",
    principalId: "principal-audit",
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
        id: "exa",
        category: "web-search",
        operations: ["search"],
        capabilities: {
          pagination: false,
          filters: ["publishedFrom", "publishedUntil"],
        },
        available: true,
        requiresConfig: false,
        fixture: false,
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
        unavailableReason: "Secret missing in test Gateway.",
      },
      {
        id: "openai-compatible",
        category: "llm",
        operations: ["expand"],
        available: true,
        requiresConfig: false,
        fixture: false,
        quotaUnits: { expand: 2 },
        allowedModels: ["gpt-4o-mini"],
      },
    ],
    limits: {
      maxRequestBodyBytes: 65536,
      maxResponseBodyBytes: 2097152,
      maxPageSize: 25,
      maxTimeoutMs: 7000,
    },
    ...overrides,
  };
}
