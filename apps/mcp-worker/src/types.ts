import type { AgentHostBounds } from "@workspace/agent-runtime";
import type { GatewayClientFailureKind } from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";

export type McpGatewayTransportMode = "http" | "service-binding";

export type McpFailureKind =
  | GatewayClientFailureKind
  | "service_binding_missing"
  | "service_binding_invalid";

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface GatewayServiceBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface McpWorkerBindings {
  MCP_ENV?: string;
  MCP_GATEWAY_TRANSPORT?: string;
  MCP_GATEWAY_URL?: string;
  MCP_GATEWAY_ALLOW_INSECURE_LOCAL?: string;
  MCP_ALLOWED_ORIGINS?: string;
  MCP_MAX_REQUEST_BODY_BYTES?: string;
  MCP_MAX_RESPONSE_BODY_BYTES?: string;
  MCP_REQUEST_DEADLINE_MS?: string;
  POROS_VERSION?: string;
  POROS_GIT_SHA?: string;
  POROS_BUILD_ID?: string;
  POROS_SERVICE?: string;
  CF_VERSION_METADATA?: {
    id: string;
    tag?: string;
    timestamp?: string;
  };
  GATEWAY?: GatewayServiceBinding;
  RL_MCP_PREAUTH?: RateLimiterBinding;
  RL_MCP_UNAUTHENTICATED?: RateLimiterBinding;
  RL_MCP_PRINCIPAL?: RateLimiterBinding;
}

export interface AuthenticatedMcpCaller {
  readonly principalId: string;
  readonly token: string;
  readonly capabilities: CapabilitiesResponse;
}

export type McpWorkerRouteLabel = "/health" | "/mcp" | "unknown";

export interface McpWorkerLogEntry {
  readonly event: string;
  readonly requestId: string;
  readonly gatewayRequestId?: string;
  readonly transport?: McpGatewayTransportMode;
  readonly failureKind?: McpFailureKind;
  readonly upstreamStatus?: number;
  readonly method?: string;
  readonly route?: McpWorkerRouteLabel;
  readonly principalId?: string;
  readonly status: number;
  readonly durationMs: number;
  readonly errorCode?: string;
}

export interface McpWorkerConfig {
  readonly env: "local" | "production";
  readonly gatewayTransport: McpGatewayTransportMode;
  readonly gatewayBaseUrl: string;
  readonly allowInsecureLocalhost: boolean;
  readonly allowedOrigins: ReadonlySet<string>;
  readonly maxRequestBodyBytes: number;
  readonly maxResponseBodyBytes: number;
  readonly requestDeadlineMs: number;
}

export interface ResolvedGatewayTransport {
  readonly mode: McpGatewayTransportMode;
  readonly baseUrl: string;
  readonly allowInsecureLocalhost: boolean;
  readonly fetch: typeof fetch;
}

export interface McpWorkerRuntimeDeps {
  readonly gatewayFetch?: typeof fetch;
  readonly now?: () => Date;
  readonly logSink?: (entry: McpWorkerLogEntry) => void;
  readonly hostBounds?: Partial<AgentHostBounds>;
  readonly requestDeadlineMs?: number;
}

export interface McpWorkerVariables {
  requestId: string;
  startedAtMs: number;
  config: McpWorkerConfig;
  caller?: AuthenticatedMcpCaller;
}

export type McpWorkerAppEnv = {
  Bindings: McpWorkerBindings;
  Variables: McpWorkerVariables;
};
