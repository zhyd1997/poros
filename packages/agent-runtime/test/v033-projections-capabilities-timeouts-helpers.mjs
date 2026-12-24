import { builtInProviders } from "@workspace/providers";

export function makeGatewayCapabilities(overrides = {}) {
  const catOf = (id) =>
    builtInProviders.find((p) => p.id === id)?.category ?? "aggregator";
  return {
    schemaVersion: 1,
    gatewayVersion: "0.3.3",
    principalId: "agent-prod",
    providers: [
      {
        id: "jobo",
        category: catOf("jobo"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "jobspipe",
        category: catOf("jobspipe"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "serpapi",
        category: catOf("serpapi"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "exa",
        category: catOf("exa"),
        available: true,
        requiresConfig: false,
        fixture: false,
        operations: ["search"],
      },
      {
        id: "greenhouse",
        category: catOf("greenhouse"),
        available: true,
        requiresConfig: true,
        fixture: false,
        operations: ["search"],
      },
    ],
    limits: {
      maxPageSize: 50,
      maxTimeoutMs: 10_000,
      providerMaxTimeoutMs: { serpapi: 20_000 },
      maxRequestBodyBytes: 65_536,
      maxResponseBodyBytes: 2 * 1024 * 1024,
    },
    ...overrides,
  };
}
