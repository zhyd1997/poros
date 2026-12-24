import { GatewayClient } from "../dist/index.js";

export function makeClient(fetchImpl, overrides = {}) {
  return new GatewayClient(
    {
      baseUrl: "https://gateway.example.test",
      token: "gw-test-token-placeholder",
      timeoutMs: 2_000,
      maxResponseBytes: 4_096,
      ...overrides,
    },
    { fetch: fetchImpl },
  );
}
