import type { AgentHostBounds } from "@workspace/agent-runtime";
import type { GatewayClientFailureKind } from "@workspace/gateway-client";
import type { CapabilitiesResponse } from "@workspace/gateway-contracts";

export type McpGatewayTransportMode = "http" | "service-binding";

export type McpFailureKind =
  | GatewayClientFailureKind
  | "service_binding_missing"
  | "service_binding_invalid"
  | "oauth_storage_unavailable";

export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface GatewayServiceBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface McpWorkerBindings {
  MCP_AUTH_MODE?: string;
  MCP_OAUTH_ISSUER?: string;
  MCP_OAUTH_ACCESS_TTL?: string;
  MCP_OAUTH_REFRESH_TTL?: string;
  MCP_OAUTH_DCR_DAILY_LIMIT?: string;
  MCP_OAUTH_DCR_PER_CALLER_DAILY_LIMIT?: string;
  MCP_LEGACY_TOKEN_DIGESTS?: string;
  OAUTH_KV?: KVNamespace;
  OAUTH_STATE?: DurableObjectNamespace<import("./oauth-state.js").OAuthState>;
  MCP_DELEGATION_PRIVATE_JWK?: string;
  MCP_DELEGATION_KID?: string;
  MCP_DELEGATION_AUDIENCE?: string;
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
  POROS_LOG_LEVEL?: string;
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

export interface McpPrincipal {
  readonly principalId: string;
}

export interface AuthenticatedMcpCaller extends McpPrincipal {
  readonly delegatedFetch?: typeof fetch;
  readonly scopes?: readonly string[];
  readonly token: string;
  readonly capabilities: CapabilitiesResponse;
}

export type McpWorkerRouteLabel =
  | "/health"
  | "/mcp"
  | "/authorize"
  | "/oauth/register"
  | "/oauth/token"
  | "/.well-known/oauth-authorization-server"
  | "/.well-known/oauth-protected-resource"
  | "unknown";

export interface OAuthTokenDiagnostics {
  readonly refreshTokenIssued?: boolean;
  readonly accessTokenExpiresIn?: number;
  readonly offlineAccessGranted?: boolean;
}

export interface McpWorkerLogEntry extends OAuthTokenDiagnostics {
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
  /** Bounded OAuth scope and protocol diagnostics; never include token material. */
  readonly requiredScope?: string;
  readonly missingScope?: string;
  readonly oauthGrantType?:
    | "authorization_code"
    | "refresh_token"
    | "revocation";
  readonly oauthCategory?: string;
  readonly oauthReason?: string;
}

export interface McpWorkerConfig {
  readonly authMode: "bearer" | "oauth" | "hybrid";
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
  readonly searchLogSink?: (entry: Readonly<Record<string, unknown>>) => void;
  readonly hostBounds?: Partial<AgentHostBounds>;
  readonly requestDeadlineMs?: number;
}

export interface McpWorkerVariables {
  requestId: string;
  startedAtMs: number;
  config: McpWorkerConfig;
  caller?: McpPrincipal;
}

export type McpWorkerAppEnv = {
  Bindings: McpWorkerBindings;
  Variables: McpWorkerVariables;
};
