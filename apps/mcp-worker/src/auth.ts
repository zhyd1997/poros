import {
  isAbortError,
  isTimeoutError,
  raceWithSignal,
  type RequestLifecycle,
} from "@workspace/agent-runtime";
import { GatewayClient, GatewayClientError } from "@workspace/gateway-client";
import {
  GATEWAY_CONTRACT_MIN_REQUIRED,
  GATEWAY_LIMITS,
  isGatewayContractCompatible,
} from "@workspace/gateway-contracts";
import {
  GatewayTransportResolutionError,
  resolveGatewayTransport,
} from "./transport.js";
import type {
  AuthenticatedMcpCaller,
  McpFailureKind,
  McpWorkerBindings,
  McpWorkerConfig,
  McpWorkerRuntimeDeps,
  ResolvedGatewayTransport,
} from "./types.js";

const VALID_BEARER_TOKEN = /^[!-~]{8,512}$/;

export type McpAuthResult =
  | {
      readonly ok: true;
      readonly caller: AuthenticatedMcpCaller;
      readonly gatewayRequestId?: string;
    }
  | {
      readonly ok: false;
      readonly status: 401 | 403 | 408 | 409 | 429 | 503 | 504;
      readonly code:
        | "AUTHENTICATION_FAILED"
        | "AUTHORIZATION_FAILED"
        | "PROTOCOL_INCOMPATIBLE"
        | "REQUEST_CANCELLED"
        | "REQUEST_TIMEOUT"
        | "RATE_LIMIT_EXCEEDED"
        | "QUOTA_EXCEEDED"
        | "GATEWAY_UNAVAILABLE"
        | "SERVICE_UNAVAILABLE";
      readonly message: string;
      readonly retryAfterMs?: number;
      readonly wwwAuthenticate?: string;
      readonly reasonEvent: string;
      readonly failureKind?: McpFailureKind;
      readonly upstreamStatus?: number;
      readonly gatewayRequestId?: string;
      /** Bounded OAuth scope and protocol diagnostics; never include token material. */
      readonly requiredScope?: string;
      readonly missingScope?: string;
      readonly oauthCategory?: string;
      readonly oauthReason?: string;
    };

export interface McpAuthTransportContext {
  readonly env?: McpWorkerBindings;
  readonly resolveTransport?: () => ResolvedGatewayTransport;
  readonly correlationId?: string;
  /**
   * When false (e.g., unsupported GET/DELETE requests on `/mcp`), OAuth
   * authentication completes after local token, revocation, expiry, audience,
   * and scope verification without issuing Gateway `/health` or
   * `/v1/capabilities` calls. Defaults to true.
   */
  readonly resolveGatewayCapabilities?: boolean;
}

/**
 * Request-scoped authentication interface shared by Bearer and OAuth modes.
 */
export interface McpRequestAuthenticator {
  authenticate(
    request: Request,
    config: McpWorkerConfig,
    deps: McpWorkerRuntimeDeps,
    lifecycle?: RequestLifecycle,
    transportContext?: McpAuthTransportContext,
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
 * Validates Authorization Bearer header syntax and
 * verifies the scoped credential against the Trusted Gateway's read-only
 * `GET /v1/capabilities` endpoint (zero upstream credits, zero cross-request
 * token caching, immediate expiry and revocation enforcement).
 */
export function createGatewayBearerAuthenticator(): McpRequestAuthenticator {
  return {
    async authenticate(
      request,
      config,
      deps,
      lifecycle,
      transportContext,
    ): Promise<McpAuthResult> {
      if (lifecycle?.isCallerCancelled() || request.signal.aborted) {
        return {
          ok: false,
          status: 408,
          code: "REQUEST_CANCELLED",
          message: "Request was cancelled during authentication.",
          reasonEvent: "mcp.auth.cancelled",
          failureKind: "cancelled",
        };
      }
      if (lifecycle?.isTimedOut()) {
        return {
          ok: false,
          status: 504,
          code: "REQUEST_TIMEOUT",
          message: "Request exceeded deadline during authentication.",
          reasonEvent: "mcp.auth.timeout",
          failureKind: "timeout",
        };
      }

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
          failureKind: "auth_rejected",
        };
      }

      let transport: ResolvedGatewayTransport;
      try {
        transport = transportContext?.resolveTransport
          ? transportContext.resolveTransport()
          : resolveGatewayTransport(transportContext?.env ?? {}, config, deps);
      } catch (error) {
        if (error instanceof GatewayTransportResolutionError) {
          return {
            ok: false,
            status: 503,
            code: "GATEWAY_UNAVAILABLE",
            message: "Unable to verify credentials with Poros Gateway.",
            reasonEvent: "mcp.auth.gateway_unavailable",
            failureKind: error.failureKind,
          };
        }
        return {
          ok: false,
          status: 503,
          code: "GATEWAY_UNAVAILABLE",
          message: "Unable to verify credentials with Poros Gateway.",
          reasonEvent: "mcp.auth.gateway_unavailable",
          failureKind: "transport_error",
        };
      }

      const remaining = lifecycle?.remainingMs();
      const timeoutMs =
        remaining !== undefined
          ? Math.max(
              100,
              Math.min(GATEWAY_LIMITS.maxTimeoutMs, Math.floor(remaining)),
            )
          : GATEWAY_LIMITS.maxTimeoutMs;

      let observedGatewayRequestId: string | undefined;
      const correlationId = transportContext?.correlationId;
      const client = new GatewayClient(
        {
          baseUrl: transport.baseUrl,
          token: extracted.token,
          allowInsecureLocalhost: transport.allowInsecureLocalhost,
          timeoutMs,
          maxResponseBytes: config.maxResponseBodyBytes,
        },
        {
          fetch: transport.fetch,
          onResponse: (meta) => {
            if (meta.requestId !== undefined) {
              observedGatewayRequestId = meta.requestId;
            }
          },
          ...(correlationId ? { correlationId } : {}),
          ...(deps.now ? { now: () => deps.now!().getTime() } : {}),
        },
      );

      const signal = lifecycle?.signal ?? request.signal;
      try {
        const capabilities = await raceWithSignal(
          client.capabilities(signal),
          signal,
        );
        const compatibility = isGatewayContractCompatible({
          clientMinContractVersion: GATEWAY_CONTRACT_MIN_REQUIRED,
          serverContractVersion: capabilities.contractVersion,
        });
        if (!compatibility.compatible) {
          return {
            ok: false,
            status: 409,
            code: "PROTOCOL_INCOMPATIBLE",
            message:
              compatibility.reason ??
              "Poros MCP Worker is incompatible with the Gateway contract version.",
            reasonEvent: "mcp.auth.protocol_incompatible",
            failureKind: "protocol_incompatible",
            ...(observedGatewayRequestId !== undefined
              ? { gatewayRequestId: observedGatewayRequestId }
              : {}),
          };
        }
        return {
          ok: true,
          caller: {
            principalId: capabilities.principalId,
            token: extracted.token,
            capabilities,
          },
          ...(observedGatewayRequestId !== undefined
            ? { gatewayRequestId: observedGatewayRequestId }
            : {}),
        };
      } catch (error) {
        if (lifecycle?.isCallerCancelled() || request.signal.aborted) {
          return {
            ok: false,
            status: 408,
            code: "REQUEST_CANCELLED",
            message: "Request was cancelled during authentication.",
            reasonEvent: "mcp.auth.cancelled",
            failureKind: "cancelled",
            ...(observedGatewayRequestId !== undefined
              ? { gatewayRequestId: observedGatewayRequestId }
              : {}),
          };
        }
        if (lifecycle?.isTimedOut() || isTimeoutError(error, lifecycle)) {
          return {
            ok: false,
            status: 504,
            code: "REQUEST_TIMEOUT",
            message: "Request exceeded deadline during authentication.",
            reasonEvent: "mcp.auth.timeout",
            failureKind: "timeout",
            ...(observedGatewayRequestId !== undefined
              ? { gatewayRequestId: observedGatewayRequestId }
              : {}),
          };
        }
        if (isAbortError(error, signal)) {
          return {
            ok: false,
            status: 408,
            code: "REQUEST_CANCELLED",
            message: "Request was cancelled during authentication.",
            reasonEvent: "mcp.auth.cancelled",
            failureKind: "cancelled",
            ...(observedGatewayRequestId !== undefined
              ? { gatewayRequestId: observedGatewayRequestId }
              : {}),
          };
        }
        if (error instanceof GatewayClientError) {
          const gatewayRequestId = error.requestId ?? observedGatewayRequestId;
          const diag = {
            ...(gatewayRequestId !== undefined ? { gatewayRequestId } : {}),
            ...(error.upstreamStatus !== undefined
              ? { upstreamStatus: error.upstreamStatus }
              : {}),
          };

          if (
            error.code === "AUTHENTICATION_FAILED" &&
            error.failureKind !== "cloudflare_infra_error"
          ) {
            return {
              ok: false,
              status: 401,
              code: "AUTHENTICATION_FAILED",
              message: "Invalid, expired, or revoked Gateway Bearer token.",
              wwwAuthenticate:
                'Bearer realm="poros-mcp", error="invalid_token"',
              reasonEvent: "mcp.auth.rejected",
              failureKind: "auth_rejected",
              ...diag,
            };
          }
          if (
            error.code === "AUTHORIZATION_FAILED" &&
            error.failureKind !== "cloudflare_infra_error"
          ) {
            return {
              ok: false,
              status: 403,
              code: "AUTHORIZATION_FAILED",
              message:
                "Gateway principal is not authorized for this operation.",
              reasonEvent: "mcp.auth.forbidden",
              failureKind: "authorization_rejected",
              ...diag,
            };
          }
          if (
            error.code === "PROTOCOL_INCOMPATIBLE" &&
            error.failureKind !== "cloudflare_infra_error"
          ) {
            return {
              ok: false,
              status: 409,
              code: "PROTOCOL_INCOMPATIBLE",
              message:
                error.message ||
                "Poros MCP Worker is incompatible with the Gateway contract version.",
              reasonEvent: "mcp.auth.protocol_incompatible",
              failureKind: "protocol_incompatible",
              ...diag,
            };
          }
          if (
            error.code === "QUOTA_EXCEEDED" &&
            error.failureKind !== "cloudflare_infra_error"
          ) {
            return {
              ok: false,
              status: 429,
              code: "QUOTA_EXCEEDED",
              message: "Gateway daily quota exceeded.",
              retryAfterMs: error.retryAfterMs,
              reasonEvent: "mcp.auth.gateway_quota_exceeded",
              failureKind: "quota_exhausted",
              ...diag,
            };
          }
          if (
            error.code === "RATE_LIMIT_EXCEEDED" &&
            error.failureKind !== "cloudflare_infra_error"
          ) {
            return {
              ok: false,
              status: 429,
              code: "RATE_LIMIT_EXCEEDED",
              message: "Gateway rate limit exceeded.",
              retryAfterMs: error.retryAfterMs,
              reasonEvent: "mcp.auth.gateway_rate_limited",
              failureKind: "rate_limited",
              ...diag,
            };
          }
          if (error.code === "PROVIDER_TIMEOUT") {
            return {
              ok: false,
              status: 504,
              code: "REQUEST_TIMEOUT",
              message: "Timed out verifying credentials with Poros Gateway.",
              reasonEvent: "mcp.auth.gateway_timeout",
              failureKind: error.failureKind ?? "timeout",
              ...diag,
            };
          }
          return {
            ok: false,
            status: 503,
            code: "GATEWAY_UNAVAILABLE",
            message: "Unable to verify credentials with Poros Gateway.",
            reasonEvent: "mcp.auth.gateway_unavailable",
            failureKind: error.failureKind ?? "gateway_http_error",
            ...diag,
          };
        }
        return {
          ok: false,
          status: 503,
          code: "GATEWAY_UNAVAILABLE",
          message: "Unable to verify credentials with Poros Gateway.",
          reasonEvent: "mcp.auth.gateway_unavailable",
          failureKind: "transport_error",
          ...(observedGatewayRequestId !== undefined
            ? { gatewayRequestId: observedGatewayRequestId }
            : {}),
        };
      }
    },
  };
}
