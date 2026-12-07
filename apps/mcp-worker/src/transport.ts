import type {
  McpGatewayTransportMode,
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "./types.js";

/**
 * Synthetic HTTPS origin used only to construct valid Request URLs when
 * dispatching over a Cloudflare Workers HTTP Service Binding (`env.GATEWAY.fetch`).
 * Cloudflare routes Service Binding calls directly to the bound Worker and
 * ignores the hostname while preserving pathname, query, method, headers, and body.
 */
export const SERVICE_BINDING_INTERNAL_ORIGIN = "https://poros-gateway.internal";

export class GatewayTransportResolutionError extends Error {
  readonly failureKind: "service_binding_missing" | "service_binding_invalid";
  readonly transport: McpGatewayTransportMode;

  constructor(
    failureKind: "service_binding_missing" | "service_binding_invalid",
    message: string,
  ) {
    super(message);
    this.name = "GatewayTransportResolutionError";
    this.failureKind = failureKind;
    this.transport = "service-binding";
  }
}

/**
 * Resolve the per-request Gateway transport strictly from operator-configured
 * Worker bindings and validated config. Never inspects untrusted request input
 * and never silently falls back from Service Binding to public HTTP or Direct mode.
 */
export function resolveGatewayTransport(
  env: McpWorkerBindings,
  config: McpWorkerConfig,
  deps: McpWorkerRuntimeDeps = {},
): ResolvedGatewayTransport {
  if (config.gatewayTransport === "service-binding") {
    const binding = env.GATEWAY;
    if (binding === undefined || binding === null) {
      throw new GatewayTransportResolutionError(
        "service_binding_missing",
        "Configured Poros Gateway Service Binding (GATEWAY) is missing.",
      );
    }
    if (typeof binding !== "object" || typeof binding.fetch !== "function") {
      throw new GatewayTransportResolutionError(
        "service_binding_invalid",
        "Configured Poros Gateway Service Binding (GATEWAY) is invalid.",
      );
    }

    // Bind receiver (`binding.fetch(...)`) so Cloudflare runtime binding `this`
    // is never lost when injected into portable GatewayClient / AgentRuntime.
    const serviceBindingFetch: typeof fetch = (input, init) =>
      binding.fetch(input, init);

    return {
      mode: "service-binding",
      baseUrl: SERVICE_BINDING_INTERNAL_ORIGIN,
      allowInsecureLocalhost: false,
      fetch: serviceBindingFetch,
    };
  }

  const httpFetch: typeof fetch =
    deps.gatewayFetch ?? ((input, init) => fetch(input, init));

  return {
    mode: "http",
    baseUrl: config.gatewayBaseUrl,
    allowInsecureLocalhost: config.allowInsecureLocalhost,
    fetch: httpFetch,
  };
}
