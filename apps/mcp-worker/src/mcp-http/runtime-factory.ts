import {
  POROS_VERSION,
  createAgentRuntime,
  type AgentRuntime,
} from "@workspace/agent-runtime";
import type {
  AuthenticatedMcpCaller,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "../types.js";

const authBoundaries = {
  bearer:
    "The MCP Worker verifies Bearer tokens through the Gateway. OAuth is disabled for this deployment.",
  oauth:
    "The MCP Worker handles OAuth 2.1 and uses short-lived signed delegation to the Gateway.",
  hybrid:
    "The MCP Worker verifies Bearer tokens through the Gateway and handles OAuth 2.1. OAuth requests use short-lived signed delegation to the Gateway.",
};

export function buildPerRequestAgentRuntime(params: {
  readonly caller: AuthenticatedMcpCaller;
  readonly gatewayTransport: ResolvedGatewayTransport;
  readonly config: McpWorkerConfig;
  readonly options: McpWorkerRuntimeDeps;
  readonly requestId: string;
}): AgentRuntime {
  const { caller, gatewayTransport, config, options } = params;
  const llmCap = caller.capabilities.providers.find(
    (p) => p.id === "openai-compatible",
  );
  const principalAllowsLlm = Boolean(
    llmCap?.available && llmCap.operations.includes("expand"),
  );
  const maxProviderCeiling = options.hostBounds?.maxProviderTimeoutMs ?? 25_000;
  const effectiveProviderMaxTimeouts: Record<string, number> = {};
  for (const [id, gwMs] of Object.entries(
    caller.capabilities.limits.providerMaxTimeoutMs ?? {},
  )) {
    const hostOverride = options.hostBounds?.providerMaxTimeouts?.[id];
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
      ...options.hostBounds,
      maxRequestBytes: config.maxRequestBodyBytes,
      maxResponseBytes: config.maxResponseBodyBytes,
      maxProviderPageSize: Math.min(
        options.hostBounds?.maxProviderPageSize ??
          caller.capabilities.limits.maxPageSize,
        caller.capabilities.limits.maxPageSize,
      ),
      maxTimeoutMs: Math.min(
        options.hostBounds?.maxTimeoutMs ??
          caller.capabilities.limits.maxTimeoutMs,
        caller.capabilities.limits.maxTimeoutMs,
      ),
      ...(Object.keys(effectiveProviderMaxTimeouts).length > 0
        ? { providerMaxTimeoutMs: effectiveProviderMaxTimeouts }
        : {}),
      allowLlmExpansion:
        (options.hostBounds?.allowLlmExpansion ?? true) && principalAllowsLlm,
    },
    allowInsecureLocalhost: gatewayTransport.allowInsecureLocalhost,
    gatewayDeps: {
      fetch: caller.delegatedFetch ?? gatewayTransport.fetch,
      correlationId: params.requestId,
      ...(options.now ? { now: () => options.now!().getTime() } : {}),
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
