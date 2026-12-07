import { GatewayClient, GatewayClientError } from "@workspace/gateway-client";
import { GATEWAY_LIMITS } from "@workspace/gateway-contracts";
import type {
  AuthenticatedMcpCaller,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
} from "./types.js";

const VALID_BEARER_TOKEN = /^[!-~]{8,512}$/;

export type McpAuthResult =
  | { readonly ok: true; readonly caller: AuthenticatedMcpCaller }
  | {
      readonly ok: false;
      readonly status: 401 | 429 | 503;
      readonly code:
        | "AUTHENTICATION_FAILED"
        | "RATE_LIMIT_EXCEEDED"
        | "GATEWAY_UNAVAILABLE";
      readonly message: string;
      readonly retryAfterMs?: number;
      readonly wwwAuthenticate?: string;
      readonly reasonEvent: string;
    };

/**
 * Clean authentication seam for the remote MCP Worker.
 *
 * v0.3 implements Gateway-delegated Bearer token verification. Future releases
 * can plug in OAuth 2.1 / OIDC JWT verification behind this interface without
 * modifying MCP tool handlers or Gateway provider dispatch.
 */
export interface McpRequestAuthenticator {
  authenticate(
    request: Request,
    config: McpWorkerConfig,
    deps: McpWorkerRuntimeDeps,
  ): Promise<McpAuthResult>;
}

export function extractBearerToken(
  authHeader: string | null,
): { token: string } | { error: "missing" | "malformed" } {
  if (!authHeader) return { error: "missing" };
  if (authHeader.length > GATEWAY_LIMITS.maxAuthorizationHeaderBytes) {
    return { error: "malformed" };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  if (!match) return { error: "malformed" };
  const token = match[1]!;
  if (!VALID_BEARER_TOKEN.test(token)) {
    return { error: "malformed" };
  }
  return { token };
}

/**
 * Default v0.3 authenticator: validates Authorization Bearer header syntax and
 * verifies the scoped credential against the Trusted Gateway's read-only
 * `GET /v1/capabilities` endpoint (zero upstream credits, zero cross-request
 * token caching, immediate expiry and revocation enforcement).
 */
export function createGatewayBearerAuthenticator(): McpRequestAuthenticator {
  return {
    async authenticate(request, config, deps): Promise<McpAuthResult> {
      const extracted = extractBearerToken(
        request.headers.get("authorization"),
      );
      if ("error" in extracted) {
        return {
          ok: false,
          status: 401,
          code: "AUTHENTICATION_FAILED",
          message: "Missing or malformed Authorization Bearer token.",
          wwwAuthenticate: 'Bearer realm="poros-mcp"',
          reasonEvent:
            extracted.error === "missing"
              ? "mcp.auth.missing"
              : "mcp.auth.malformed",
        };
      }

      const client = new GatewayClient(
        {
          baseUrl: config.gatewayBaseUrl,
          token: extracted.token,
          allowInsecureLocalhost: config.allowInsecureLocalhost,
          maxResponseBytes: config.maxResponseBodyBytes,
        },
        {
          ...(deps.gatewayFetch ? { fetch: deps.gatewayFetch } : {}),
          ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
        },
      );

      try {
        const capabilities = await client.capabilities(request.signal);
        return {
          ok: true,
          caller: {
            principalId: capabilities.principalId,
            token: extracted.token,
            capabilities,
          },
        };
      } catch (error) {
        if (error instanceof GatewayClientError) {
          if (error.code === "AUTHENTICATION_FAILED") {
            return {
              ok: false,
              status: 401,
              code: "AUTHENTICATION_FAILED",
              message: "Invalid, expired, or revoked Gateway Bearer token.",
              wwwAuthenticate:
                'Bearer realm="poros-mcp", error="invalid_token"',
              reasonEvent: "mcp.auth.rejected",
            };
          }
          if (error.code === "RATE_LIMIT_EXCEEDED") {
            return {
              ok: false,
              status: 429,
              code: "RATE_LIMIT_EXCEEDED",
              message: "Gateway rate limit exceeded.",
              retryAfterMs: error.retryAfterMs,
              reasonEvent: "mcp.auth.gateway_rate_limited",
            };
          }
        }
        return {
          ok: false,
          status: 503,
          code: "GATEWAY_UNAVAILABLE",
          message: "Unable to verify credentials with Poros Gateway.",
          reasonEvent: "mcp.auth.gateway_unavailable",
        };
      }
    },
  };
}
