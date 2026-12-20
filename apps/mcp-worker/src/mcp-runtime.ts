import { POROS_VERSION, createAgentRuntime } from "@workspace/agent-runtime";
import type { AuthenticatedMcpCaller } from "./types.js";
import type {
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "./types.js";

const authBoundaries = {
  bearer:
    "The MCP Worker verifies Bearer tokens through the Gateway. OAuth is disabled for this deployment.",
  oauth:
    "The MCP Worker handles OAuth 2.1 and uses short-lived signed delegation to the Gateway.",
  hybrid:
    "The MCP Worker verifies Bearer tokens through the Gateway and handles OAuth 2.1. OAuth requests use short-lived signed delegation to the Gateway.",
};

export function createGatewayAgentRuntime(params: {
  readonly caller: AuthenticatedMcpCaller;
  readonly config: McpWorkerConfig;
  readonly deps: McpWorkerRuntimeDeps;
  readonly gatewayTransport: ResolvedGatewayTransport;
  readonly correlationId: string;
}) {
  const { caller, config, deps, gatewayTransport, correlationId } = params;
  const llmCap = caller.capabilities.providers.find(
    (p) => p.id === "openai-compatible",
  );
  const principalAllowsLlm = Boolean(
    llmCap && llmCap.available && llmCap.operations.includes("expand"),
  );
  const gatewayProviderTimeouts =
    caller.capabilities.limits.providerMaxTimeoutMs ?? {};
  const effectiveProviderMaxTimeouts: Record<string, number> = {};
  for (const [id, gwMs] of Object.entries(gatewayProviderTimeouts)) {
    const hostOverride = deps.hostBounds?.providerMaxTimeouts?.[id];
    const maxProviderCeiling = deps.hostBounds?.maxProviderTimeoutMs ?? 25_000;
    effectiveProviderMaxTimeouts[id] = Math.min(
      gwMs,
      hostOverride ?? maxProviderCeiling,
      maxProviderCeiling,
    );
  }
  const gatewayClientTimeoutMs = Math.max(
    caller.capabilities.limits.maxTimeoutMs,
    ...Object.values(effectiveProviderMaxTimeouts),
  );

  return createAgentRuntime({
    executionConfig: {
      mode: "gateway",
      gateway: {
        baseUrl: gatewayTransport.baseUrl,
        token: caller.token,
        timeoutMs: gatewayClientTimeoutMs,
        maxResponseBytes: caller.capabilities.limits.maxResponseBodyBytes,
      },
    },
    availableExecutionModes: ["gateway"],
    hostBounds: {
      ...deps.hostBounds,
      maxRequestBytes: config.maxRequestBodyBytes,
      maxResponseBytes: config.maxResponseBodyBytes,
      maxProviderPageSize: Math.min(
        deps.hostBounds?.maxProviderPageSize ??
          caller.capabilities.limits.maxPageSize,
        caller.capabilities.limits.maxPageSize,
      ),
      maxTimeoutMs: Math.min(
        deps.hostBounds?.maxTimeoutMs ??
          caller.capabilities.limits.maxTimeoutMs,
        caller.capabilities.limits.maxTimeoutMs,
      ),
      ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
        ? { providerMaxTimeouts: effectiveProviderMaxTimeouts }
        : {}),
      allowLlmExpansion:
        (deps.hostBounds?.allowLlmExpansion ?? true) && principalAllowsLlm,
    },
    allowInsecureLocalhost: gatewayTransport.allowInsecureLocalhost,
    gatewayDeps: {
      fetch: caller.delegatedFetch ?? gatewayTransport.fetch,
      correlationId,
      ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
    },
    authMetadata: {
      required: true,
      scheme: caller.scopes ? "oauth" : "bearer-token",
      credentialSource: "http-authorization-header",
      oauthSupported: config.authMode !== "bearer",
      oauthExtensionBoundary: authBoundaries[config.authMode],
    },
    version: POROS_VERSION,
  });
}
